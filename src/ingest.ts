import { existsSync, watch, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { extractCandidates } from './candidate.js'
import { evolveCandidate } from './evolution.js'
import { scanKnowledgeCorpus } from './retrieval.js'
import { extractSourceReferences } from './source-reference.js'
import { reconcileSourcePages, reconcileArchivedSourceReviews, referencedPages, sourceAuditFingerprint } from './source-reconciliation.js'
import { createTaskQueue } from './task-queue.js'
import { DEFAULTS } from './config.js'
import { loadGovernance } from './skill.js'
import { readReviews } from './governance-store.js'
import { withGovernanceLock } from './governance-lock.js'
import { hashText, readText, readStableSourceSnapshot, readStableMissingSourceSnapshot, resolveLogContext, verifySourceSnapshot, walkMarkdownFiles, writeJsonAtomic, nowIso, pathWithin } from './utils.js'

function stateError(message){
  const error=new Error(message)
  error.code='LOCAL_STATE_INVALID'
  return error
}

function knownPath(config,paths,value){
  if(typeof value!=='string'||!/^00Projects\/[^/.][^/]*\/日志\/[^/.][^/]*\.md$/u.test(value)||/[<>:"|?*\\\x00-\x1f]/u.test(value)||value.split('/').some(part=>part==='.'||part==='..'))return null
  const path=join(config.vaultPath,...value.split('/'))
  const context=resolveLogContext(config,paths,path)
  return context?.logRelative===value&&pathWithin(paths.PROJECTS,path)?path:null
}

function validObservedAt(value,now){
  const time=Date.parse(value||'')
  return Number.isFinite(time)&&time<=now?value:null
}

// A removed file cannot be found by walking the projects tree. Include
// durable ingest checkpoints and source links in live knowledge pages.
export function knownLogPaths(config,paths){
  const pathsToCheck=new Set(walkMarkdownFiles(paths.PROJECTS).filter(path=>resolveLogContext(config,paths,path)))
  const states=join(paths.RUNTIME,'ingest')
  if(existsSync(states))for(const file of readdirSync(states).filter(name=>name.endsWith('.json'))){
    try{
      const state=JSON.parse(readText(join(states,file)))
      const path=knownPath(config,paths,state.source_log)
      if(path)pathsToCheck.add(path)
    }catch(error){console.error('[knowledge-evolution] ingest state discovery failed | file='+file,error)}
  }
  for(const page of scanKnowledgeCorpus(config,paths).pages)for(const ref of extractSourceReferences(page.text)){
    const path=knownPath(config,paths,ref.endsWith('.md')?ref:ref+'.md')
    if(path)pathsToCheck.add(path)
  }
  return [...pathsToCheck].sort()
}

const ingestQueues=globalThis[Symbol.for('knowledge-evolution.ingest-queues.v1')]??=new Map()
export async function processLog(ctx,config,paths,governance,workspace,fullPath,isStopped=()=>false,currentGovernance=null){
  const key=resolve(fullPath).toLowerCase()
  const previous=ingestQueues.get(key)||Promise.resolve()
  const next=previous.catch(()=>{}).then(()=>processLogUnlocked(ctx,config,paths,governance,workspace,fullPath,isStopped,currentGovernance))
  ingestQueues.set(key,next)
  try{return await next}finally{if(ingestQueues.get(key)===next)ingestQueues.delete(key)}
}

// Historical execution receipts stay immutable. Completion follows the live
// review record, not the manual_review value written before the user decided.
export async function hasUnresolvedReviews(paths,state){
  const refs=[...(state.source_audit_results||[]).filter(item=>item.status==='manual_review'),
    ...(state.results||[]).map(item=>item.execution).filter(item=>item?.status==='manual_review')]
  if(!refs.length)return false
  return withGovernanceLock(paths,()=>{
    const reviews=new Map(readReviews(paths).map(item=>[item.record.review_id,item.record]))
    return refs.some(item=>!item.review_id||reviews.get(item.review_id)?.status!=='resolved')
  })
}

async function processLogUnlocked(ctx,config,paths,governance,workspace,fullPath,isStopped,currentGovernance){
  const context=resolveLogContext(config,paths,fullPath)
  if(!context||isStopped())return
  const missing=!existsSync(fullPath)
  const snapshot=missing?await readStableMissingSourceSnapshot(config,context):await readStableSourceSnapshot(config,context)
  const fingerprint=hashText(JSON.stringify([snapshot.logHash,snapshot.projectOverviewHash,governance]))
  const statePath=join(paths.RUNTIME,'ingest',hashText(context.logRelative)+'.json')
  let state=null
  if(existsSync(statePath)){
    try{state=JSON.parse(readText(statePath))}catch{throw stateError('日志处理状态损坏，请检查: '+statePath)}
    if(!state||typeof state!=='object'||Array.isArray(state))throw stateError('日志处理状态必须是对象，请检查: '+statePath)
  }
  if(state?.status==='awaiting_review'&&!await hasUnresolvedReviews(paths,state)){
    state.status='completed';state.reviews_resolved_at=nowIso()
    writeJsonAtomic(statePath,state)
  }
  if(!snapshot.logText.trim())await reconcileArchivedSourceReviews(paths,snapshot)
  if(!snapshot.logText.trim()){
    const now=Date.now(),grace=config.sourceRemovalGraceMs??DEFAULTS.sourceRemovalGraceMs
    if(missing){
      const first=validObservedAt(state?.source_missing_since,now)||nowIso()
      if(!state)state={schema_version:'2.0',source_log:context.logRelative,status:'waiting_source_removal'}
      state.source_missing_since=first
      delete state.source_empty_since
      if(!state.source_wait_previous_status&&['completed','awaiting_review'].includes(state.status))state.source_wait_previous_status=state.status
      if(now-Date.parse(first)<grace){state.status='waiting_source_removal';state.last_error='等待确认日志文件持续缺失';writeJsonAtomic(statePath,state);return {status:state.status}}
      if(snapshot.projectOverviewAbsent){state.status='waiting_environment';state.last_error='项目概况也不存在，可能是整个项目暂时不可用';writeJsonAtomic(statePath,state);return {status:state.status}}
      const missingSiblings=knownLogPaths(config,paths).filter(path=>{
        const sibling=resolveLogContext(config,paths,path)
        return sibling?.projectName===context.projectName&&!existsSync(path)
      })
      if(missingSiblings.length>1){state.status='waiting_bulk_removal';state.last_error='同一项目有多篇日志同时缺失，暂停自动归档以避免目录移动或同步故障误撤回';writeJsonAtomic(statePath,state);return {status:state.status}}
    }else{
      // mtime can be preserved by sync/copy tools. Use first observation,
      // not filesystem age. Legacy completed empty-source reviews establish a
      // trusted earlier observation for migration of the current vault state.
      const priorEmpty=state?.status==='completed'&&Array.isArray(state?.candidates)&&state.candidates.length===0&&
        state?.source_audit_results?.some(item=>item.status==='manual_review')&&
        (state.fingerprint===fingerprint||state.source_audit_results.some(item=>/来源日志已清空|source_log_empty/u.test(item.reason||'')))
          ?validObservedAt(state.completed_at||state.updated_at,now):null
      const first=validObservedAt(state?.source_empty_since,now)||priorEmpty||nowIso()
      if(!state)state={schema_version:'2.0',source_log:context.logRelative,status:'waiting_source_removal'}
      state.source_empty_since=first
      delete state.source_missing_since
      if(!state.source_wait_previous_status&&['completed','awaiting_review'].includes(state.status))state.source_wait_previous_status=state.status
      if(now-Date.parse(first)<grace){
        state.status='waiting_source_removal';state.last_error='等待确认日志内容持续为空';writeJsonAtomic(statePath,state);return {status:state.status}
      }
      if(snapshot.projectOverviewAbsent){state.status='waiting_environment';state.last_error='项目概况不存在，可能是整个项目暂时不可用';writeJsonAtomic(statePath,state);return {status:state.status}}
    }
  }else if(state){
    delete state.source_missing_since;delete state.source_empty_since
    if(state.source_wait_previous_status&&state.fingerprint===fingerprint&&
      state.source_audit_fingerprint===sourceAuditFingerprint(snapshot,scanKnowledgeCorpus(config,paths))){
      state.status=state.source_wait_previous_status
      delete state.source_wait_previous_status
      state.last_error=null
      writeJsonAtomic(statePath,state)
      return {status:state.status,skipped:true}
    }
    delete state.source_wait_previous_status
  }
  const currentAuditFingerprint=()=>sourceAuditFingerprint(snapshot,scanKnowledgeCorpus(config,paths))
  if(state?.fingerprint===fingerprint&&['completed','awaiting_review'].includes(state.status)&&state.source_audit_fingerprint===currentAuditFingerprint())return {status:state.status,skipped:true}
  const existingState=state
  const hadReferencedPages=referencedPages(scanKnowledgeCorpus(config,paths),context.logRelative).length>0
  if(state?.fingerprint===fingerprint){
    if(['blocked','failed_permanent'].includes(state.status)){
      if(state.failure_kind==='data')return {status:state.status,skipped:true}
      // Older builds blocked every error indiscriminately. Unknown legacy failures
      // must regain bounded retries without discarding checkpoint or counters.
      state.status='failed';state.failure_kind='transient'
      state.next_retry_at=new Date(Date.now()+(config.ingestRetryMaxMs??DEFAULTS.ingestRetryMaxMs)).toISOString()
      writeJsonAtomic(statePath,state)
    }
    if(state.status==='failed'&&Date.now()<Date.parse(state.next_retry_at||''))return {status:'failed',skipped:true,next_retry_at:state.next_retry_at}
  }
  if(state?.fingerprint===fingerprint && (!Array.isArray(state.candidates)||!Array.isArray(state.results)||!Number.isInteger(state.next_candidate)||state.next_candidate<0||state.next_candidate>state.candidates.length)){
    const error=stateError('日志处理进度结构损坏，请检查: '+statePath)
    Object.assign(state,{status:'blocked',failure_kind:'data',last_error:String(error),last_failed_at:nowIso(),next_retry_at:null})
    writeJsonAtomic(statePath,state)
    throw error
  }
  const check=()=>{
    if(isStopped())throw new Error('日志处理已停止')
    if(currentGovernance&&hashText(JSON.stringify(currentGovernance()))!==hashText(JSON.stringify(governance)))throw new Error('日志处理期间治理规则已变化')
    const source=verifySourceSnapshot(snapshot)
    if(!source.ok)throw new Error('原始资料已变化: '+source.reason)
  }
  if(state?.fingerprint!==fingerprint || !Array.isArray(state?.candidates)){
    state={schema_version:'2.0',source_log:context.logRelative,fingerprint,status:'processing',candidates:[],extraction_completed:false,next_candidate:0,results:[],source_audit_pending:!!existingState||hadReferencedPages,source_audit_fingerprint:null,source_audit_results:[],failure_count:0,next_retry_at:null,last_error:null,last_failed_at:null,
      source_missing_since:missing?existingState?.source_missing_since:null,
      source_empty_since:!missing&&!snapshot.logText.trim()?existingState?.source_empty_since:null}
    writeJsonAtomic(statePath,state)
  }else if(state.source_audit_fingerprint!==currentAuditFingerprint()||
    ['waiting_source_removal','waiting_environment','waiting_bulk_removal'].includes(state.status)){
    if(['waiting_source_removal','waiting_environment','waiting_bulk_removal'].includes(state.status))state.source_audit_fingerprint=null
    state.source_audit_pending=true
  }
  try{
    check()
    state.status='processing'
    writeJsonAtomic(statePath,state)
    const validatedTargets=[]
    if(state.extraction_completed===false){
      const extracted=snapshot.logText.trim()?await extractCandidates(ctx,config,governance.extraction,snapshot,workspace):{candidates:[]}
      check()
      state.candidates=extracted.candidates;state.extraction_completed=true
      writeJsonAtomic(statePath,state)
    }
    for(let i=state.next_candidate;i<state.candidates.length;i++){
      check()
      const result=await evolveCandidate(ctx,config,paths,governance,workspace,snapshot,state.candidates[i],()=>isStopped()||(currentGovernance&&hashText(JSON.stringify(currentGovernance()))!==hashText(JSON.stringify(governance))))
      if(result.validation?.verdict==='pass'&&result.execution?.status==='committed'&&['REWRITE_KNOWLEDGE','CREATE_KNOWLEDGE'].includes(result.execution.action))validatedTargets.push(result.execution.target)
      state.results.push({relation:result.relation.relation,action:result.plan.action,execution:result.execution})
      state.next_candidate=i+1
      state.updated_at=nowIso()
      writeJsonAtomic(statePath,state)
    }
    if(state.source_audit_pending&&state.source_audit_fingerprint!==currentAuditFingerprint()){
      check()
      const audited=await reconcileSourcePages(ctx,config,paths,governance,workspace,snapshot,
        ()=>isStopped()||(currentGovernance&&hashText(JSON.stringify(currentGovernance()))!==hashText(JSON.stringify(governance))),validatedTargets)
      check()
      state.source_audit_results=audited.map(item=>({target:item.target,status:item.status,history_id:item.execution?.history_id||null,review_id:item.execution?.review_id||null,reason:item.reason||item.validation?.reason||null}))
    }
    state.source_audit_pending=false
    state.source_audit_fingerprint=currentAuditFingerprint()
    state.updated_at=nowIso()
    writeJsonAtomic(statePath,state)
    check()
    const hasPendingReview=await hasUnresolvedReviews(paths,state)
    state.status=hasPendingReview?'awaiting_review':'completed'
    state.completed_at=nowIso()
    state.failure_count=0;state.next_retry_at=null;state.last_error=null;state.last_failed_at=null;state.failure_kind=null
    delete state.error
    writeJsonAtomic(statePath,state)
    console.log('[knowledge-evolution] 日志处理'+(hasPendingReview?'待人工核对':'完成')+' | log='+context.logRelative+' | candidates='+state.candidates.length)
  }catch(error){
    const malformed=['MALFORMED_RESPONSE','MODEL_SUBMISSION_MISSING'].includes(error?.code)||
      /tool input is invalid JSON/u.test(String(error?.message||''))
    const base=malformed?Math.min(config.ingestRetryBaseMs??DEFAULTS.ingestRetryBaseMs,30000):
      config.ingestRetryBaseMs??DEFAULTS.ingestRetryBaseMs
    const cap=malformed?Math.min(config.ingestRetryMaxMs??DEFAULTS.ingestRetryMaxMs,120000):
      config.ingestRetryMaxMs??DEFAULTS.ingestRetryMaxMs
    state.failure_count=(state.failure_count||0)+1
    // Never infer a permanent data fault from provider error wording or count.
    // Unknown runtime/model errors remain transient, even after prolonged outage.
    state.failure_kind=error?.code==='LOCAL_STATE_INVALID'?'data':'transient'
    state.status=state.failure_kind==='data'?'blocked':'failed'
    state.error=state.last_error=String(error);state.updated_at=state.last_failed_at=nowIso()
    state.next_retry_at=state.status==='blocked'?null:new Date(Date.parse(state.last_failed_at)+Math.min(cap,base*2**Math.min(state.failure_count-1,30))).toISOString()
    writeJsonAtomic(statePath,state)
    throw error
  }
}

export function startWatcher(ctx,config,paths,governance,workspace,onProjectChanged=null){
  if(!existsSync(paths.PROJECTS))throw new Error('缺少项目目录: '+paths.PROJECTS)
  const queue=createTaskQueue({
    delayMs:config.debounceMs,
    // processLog owns the durable retry budget; minute reconciliation must not
    // start a new in-memory burst after every persistent failure.
    maxRetries:0,
    run:fullPath=>processLog(ctx,config,paths,loadGovernance(paths),workspace,fullPath,queue.isStopped,()=>loadGovernance(paths)),
    onError:(error,path)=>console.error('[knowledge-evolution] ingest failed | file='+path,error),
  })
  const scan=()=>{
    try{for(const path of knownLogPaths(config,paths))queue.schedule(path)}
    catch(error){console.error('[knowledge-evolution] 日志补扫失败',error)}
  }
  const watcher=watch(paths.PROJECTS,{recursive:true},(_type,filename)=>{
    if(!filename)return
    try{
      const parts=filename.toString().replace(/\\/g,'/').split('/').filter(Boolean)
      if(parts.length===2&&parts[1]==='项目概况.md'){
        for(const path of walkMarkdownFiles(join(paths.PROJECTS,parts[0],'日志')))queue.schedule(path)
        onProjectChanged?.(parts[0]);return
      }
      const fullPath=join(paths.PROJECTS,...parts)
      if(resolveLogContext(config,paths,fullPath)){queue.schedule(fullPath);onProjectChanged?.(parts[0])}
    }catch(error){console.error('[knowledge-evolution] 日志事件处理失败',error)}
  })
  watcher.on('error',error=>console.error('[knowledge-evolution] watcher error',error))
  const startup=setTimeout(scan,1000)
  const reconcile=setInterval(scan,60000)
  console.log('[knowledge-evolution] 日志监听已启动 | root='+paths.PROJECTS)
  return ()=>{queue.stop();watcher.close();clearTimeout(startup);clearInterval(reconcile)}
}
