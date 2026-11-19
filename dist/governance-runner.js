import { existsSync, readdirSync, watch } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { withEvolutionQueue } from './evolution.js'
import { withGovernanceLock } from './governance-lock.js'
import { readReviews, saveReview, decisionInput, decisionId, targetOf } from './governance-store.js'
import { createTaskQueue } from './task-queue.js'
import { generatePlan } from './knowledge-plan.js'
import { validatePlan } from './validator.js'
import { executeEligibleAction } from './knowledge-update.js'
import { scanKnowledgeCorpus } from './retrieval.js'
import { resolveProjectSource, validateSourceReferences } from './source-reference.js'
import { candidateEvidence, hashText, nowIso, readStableSourceSnapshot, readText, resolveLogContext, resolveKnowledgeTarget, verifySourceSnapshot, validateKnowledgeDocument } from './utils.js'

const DECISIONS=new Set(['approve_candidate','approve_exact','keep_current','custom','defer'])
function historyForReview(paths,id){
  const stack=[paths.HISTORY]
  while(stack.length){
    const dir=stack.pop()
    if(!existsSync(dir))continue
    for(const item of readdirSync(dir,{withFileTypes:true})){
      if(item.name.startsWith('.')||item.name==='pending')continue
      const file=join(dir,item.name)
      if(item.isDirectory()){stack.push(file);continue}
      if(!item.isFile()||!item.name.endsWith('.json'))continue
      const record=JSON.parse(readText(file))
      if(record.status==='committed'&&record.human_decision?.review_id===id)return record
    }
  }
  return null
}

function sourcePath(config,paths,relative){
  return resolveProjectSource(config,paths,relative).path
}

async function sourceSnapshot(config,paths,record){
  const evidence=record.evidence?.length?record.evidence:candidateEvidence(record.candidate,{context:{logRelative:record.source_log}})
  if(!evidence.length)throw new Error('治理事项没有可验证的日志证据')
  const first=sourcePath(config,paths,evidence[0].source_log)
  const context=resolveLogContext(config,paths,first)
  if(!context)throw new Error('首条来源必须是项目日志')
  const snapshot=await readStableSourceSnapshot(config,context)
  snapshot.extraSourceHashes=[]
  for(const source of new Set([...(record.source_logs||[]),...evidence.map(e=>e.source_log)])){
    const path=sourcePath(config,paths,source),text=readText(path)
    snapshot.extraSourceHashes.push({path,relative:source,hash:hashText(text)})
    for(const e of evidence.filter(e=>e.source_log===source)){
      if(typeof e.excerpt!=='string'||!e.excerpt.trim()||!text.replace(/\s+/g,'').includes(e.excerpt.replace(/\s+/g,'')))throw new Error('原始来源不再包含治理证据: '+source)
    }
  }
  return {snapshot,candidate:{...record.candidate,evidence,evidence_excerpt:evidence[0].excerpt}}
}

export function governanceSourceFingerprint(snapshot){
  return hashText(JSON.stringify([snapshot.projectOverviewHash,hashText(snapshot.logText),
    snapshot.extraSourceHashes.map(item=>[item.relative,item.hash]).sort((a,b)=>a[0].localeCompare(b[0]))]))
}

export function approvedPlanHash(plan){
  return hashText(JSON.stringify([plan.action,plan.target,plan.current_content_hash,plan.proposed_content]))
}

export function governanceReviewFingerprint(record){
  return hashText(JSON.stringify([record.review_id,record.target,record.candidate,record.evidence,record.source_logs,
    record.relation,record.plan,record.reason,record.observations,record.proposal_instruction]))
}

export async function prepareGovernanceProposal(ctx,config,paths,governance,workspace,record){
  const {snapshot,candidate}=await sourceSnapshot(config,paths,record)
  const corpus=scanKnowledgeCorpus(config,paths),target=targetOf(record)
  if(target){resolveKnowledgeTarget(config,paths,target);if(!corpus.pages.some(p=>p.relative===target))throw new Error('治理目标知识已不存在')}
  const relation={...record.relation,relation:target?(record.relation?.relation||'content_refinement'):'new_knowledge',primary_target:target,
    planned_action:target?'REWRITE_KNOWLEDGE':'CREATE_KNOWLEDGE',reason:record.proposal_instruction||record.reason||'待人工审阅的知识变更'}
  const direction=record.proposal_instruction?{decision:'custom',decision_note:record.proposal_instruction,candidate_direction:record.candidate?.statement,
    original_relation:record.relation,observations:record.observations||[],governance_reason:record.reason}:null
  let plan=await generatePlan(ctx,config,governance.plan,snapshot,candidate,relation,corpus.pages,workspace,direction)
  let validation
  for(let attempt=0;attempt<2;attempt++){
    const document=validateKnowledgeDocument(plan.proposed_content,candidate.evidence.map(e=>e.source_log))
    if(!document.ok)throw new Error(document.reason)
    const sources=validateSourceReferences({config,paths,snapshot,candidate,action:plan.action,content:plan.proposed_content,
      currentContent:corpus.pages.find(p=>p.relative===target)?.text||''})
    if(!sources.ok)throw new Error(sources.reason)
    validation=await validatePlan(ctx,config,governance.validation,snapshot,candidate,relation,plan,corpus.pages,workspace)
    if(validation.verdict==='pass'||attempt===1)break
    const failed={plan,validation}
    plan=await generatePlan(ctx,config,governance.plan,snapshot,candidate,relation,corpus.pages,workspace,direction,failed)
  }
  const source=verifySourceSnapshot(snapshot)
  if(!source.ok)throw new Error('治理来源已变化: '+source.reason)
  if(scanKnowledgeCorpus(config,paths).fingerprint!==corpus.fingerprint)throw new Error('知识库已变化，必须重新生成治理计划')
  return {snapshot,candidate,corpus,relation,plan,validation,
    source_fingerprint:governanceSourceFingerprint(snapshot),corpus_fingerprint:corpus.fingerprint,
    governance_fingerprint:hashText(JSON.stringify(governance)),plan_hash:approvedPlanHash(plan)}
}

export function processGovernanceDecision(ctx,config,paths,governance,workspace,mdPath,isStopped=()=>false,currentGovernance=null){
  // Global lock order: evolution first, governance second. Normal evolution uses
  // the same order when it records a manual review; matching never takes evolution.
  return withEvolutionQueue(config.vaultPath,()=>withGovernanceLock(paths,async()=>{
    const entry=readReviews(paths).find(e=>resolve(e.mdPath)===resolve(mdPath))
    if(!entry||!existsSync(entry.mdPath)||isStopped())return {status:'skipped'}
    let record=entry.record,input,id,rawInputHash,attemptStarted=false
    if(record.status==='resolved')return {status:'resolved',review_id:record.review_id,skipped:true}
    try{
      // A write may have committed immediately before a process crash or a failed
      // queue-state save. Its history is the execution receipt; never write twice.
      const committed=historyForReview(paths,record.review_id)
      if(committed){
        record={...record,...committed.human_decision,status:'resolved',resolved_at:committed.finished_at,
          resolution:'已从知识变更 history 恢复完成状态',final_action:committed.action,history_id:committed.transaction_id,last_error:''}
        saveReview(paths,entry,record,{preserveInput:false,allowMalformed:true})
        return {status:'resolved',history_id:record.history_id,recovered:true}
      }
      rawInputHash=hashText(readText(entry.mdPath))
      if(record.failed_input_hash===rawInputHash&&record.status==='failed_retriable'&&((record.attempt_count||0)>=3||Date.now()<Date.parse(record.next_retry_at||'')))return {status:'failed_retriable',skipped:true}
      input=decisionInput(readText(entry.mdPath));id=decisionId(input)
      if(input.review_id!==record.review_id)throw new Error('review_id 不允许修改')
      if(!input.decision||input.decision==='defer'){
        if(record.decision!==input.decision||record.decision_note!==input.decision_note||record.status!=='pending'){
          saveReview(paths,entry,{...record,status:'pending',decision:input.decision,decision_note:input.decision_note,last_error:''},{preserveInput:false,expectedDecision:id})
        }
        return {status:'pending',skipped:true}
      }
      if(record.last_attempt_id===id&&record.status==='failed_retriable' && ((record.attempt_count||0)>=3||Date.now()<Date.parse(record.next_retry_at||'')))return {status:'failed_retriable',skipped:true}
      if(!DECISIONS.has(input.decision))throw new Error('非法 decision: '+input.decision)
      if(['custom','keep_current'].includes(input.decision)&&!input.decision_note)throw new Error(input.decision+' 必须填写 decision_note，记录人工治理方向或保留理由')
      const human={review_id:record.review_id,decision_id:id,decision:input.decision,decision_note:input.decision_note,decided_at:record.last_attempt_id===id&&record.decided_at?record.decided_at:nowIso()}
      record={...record,...human,status:'processing',approved_plan:input.decision==='approve_exact'?record.approved_plan:null,
        last_attempt_id:id,attempt_count:record.last_attempt_id===id?(record.attempt_count||0)+1:1,
        decision_history:[...(record.decision_history||[]),{...human,attempted_at:nowIso()}],last_error:'',resolved_at:null}
      attemptStarted=true
      saveReview(paths,entry,record,{preserveInput:false,expectedDecision:id})
      const check=()=>{
        if(isStopped())throw new Error('治理执行已停止')
        if(currentGovernance&&hashText(JSON.stringify(currentGovernance()))!==hashText(JSON.stringify(governance)))throw new Error('治理规则在执行期间已变化')
        if(decisionId(decisionInput(readText(entry.mdPath)))!==id)throw new Error('人工决定在执行期间已改变')
      }
      check()
      if(input.decision==='keep_current'){
        record={...record,status:'resolved',resolved_at:nowIso(),resolution:input.decision_note,final_action:'NO_OP',history_id:null}
        saveReview(paths,entry,record,{preserveInput:false,expectedDecision:id})
        return {status:'resolved',final_action:'NO_OP'}
      }
      const {snapshot,candidate}=await sourceSnapshot(config,paths,record)
      const corpus=scanKnowledgeCorpus(config,paths),target=targetOf(record)
      if(target){resolveKnowledgeTarget(config,paths,target);if(!corpus.pages.some(p=>p.relative===target))throw new Error('治理目标知识已不存在')}
      const relation={...record.relation,relation:target?(record.relation?.relation||'content_refinement'):'new_knowledge',primary_target:target,
        planned_action:target?'REWRITE_KNOWLEDGE':'CREATE_KNOWLEDGE',reason:input.decision_note||'人工确认按候选方向处理'}
      const approved=input.decision==='approve_exact'?record.approved_plan:null
      if(input.decision==='approve_exact'&&!approved)throw new Error('缺少已审批的完整方案，拒绝执行')
      if(approved){
        const freshGovernanceHash=hashText(JSON.stringify(governance))
        if(approved.plan_hash!==approvedPlanHash(approved.plan)||approved.review_fingerprint!==governanceReviewFingerprint(record)||
          approved.source_fingerprint!==governanceSourceFingerprint(snapshot)||
          approved.corpus_fingerprint!==corpus.fingerprint||approved.governance_fingerprint!==freshGovernanceHash){
          throw new Error('已审批方案已过期：来源、知识库、治理规则或拟写内容发生变化')
        }
      }
      const direction={...human,candidate_direction:record.candidate?.statement,original_relation:record.relation,observations:record.observations||[],
        governance_reason:record.reason,...(approved?{approved_exact_content:true,approved_plan_hash:approved.plan_hash}:{} )}
      check()
      const plan=approved?{...approved.plan,human_decision:direction}:await generatePlan(ctx,config,governance.plan,snapshot,candidate,relation,corpus.pages,workspace,direction)
      const document=validateKnowledgeDocument(plan.proposed_content,candidate.evidence.map(e=>e.source_log))
      if(!document.ok)throw new Error(document.reason)
      const sources=validateSourceReferences({config,paths,snapshot,candidate,action:plan.action,content:plan.proposed_content,currentContent:corpus.pages.find(p=>p.relative===target)?.text||''})
      if(!sources.ok)throw new Error(sources.reason)
      check()
      const validation=await validatePlan(ctx,config,governance.validation,snapshot,candidate,relation,plan,corpus.pages,workspace,direction)
      record={...record,last_plan:plan,last_validation:validation}
      if(validation.verdict!=='pass')throw new Error('人工决定实现校验未通过: '+validation.reason)
      check()
      const source=verifySourceSnapshot(snapshot)
      if(!source.ok)throw new Error('治理来源已变化: '+source.reason)
      if(scanKnowledgeCorpus(config,paths).fingerprint!==corpus.fingerprint)throw new Error('知识库已变化，必须重新生成治理计划')
      const execution=await executeEligibleAction({config,paths,snapshot,candidate,relation,plan,validation,
        onManualReview:details=>{throw new Error(details.reason)}})
      if(execution.status!=='committed')throw new Error('治理写入未提交: '+execution.status)
      record={...record,status:'resolved',resolved_at:nowIso(),resolution:plan.change_summary,final_action:execution.action,history_id:execution.history_id,last_error:''}
      saveReview(paths,entry,record,{preserveInput:false,expectedDecision:id})
      return {status:'resolved',final_action:execution.action,history_id:execution.history_id}
    }catch(error){
      if(String(error).includes('已审批方案已过期')){
        record={...record,status:'pending',decision:'',decision_note:'',approved_plan:null,last_error:String(error),resolved_at:null}
        saveReview(paths,entry,record,{preserveInput:false,allowMalformed:true})
        return {status:'pending',stale:true,error:String(error)}
      }
      const sameAttempt=id?record.last_attempt_id===id:record.failed_input_hash===rawInputHash
      const attempts=attemptStarted?record.attempt_count:(sameAttempt?(record.attempt_count||0)+1:1)
      record={...record,status:'failed_retriable',resolved_at:null,last_error:String(error),failed_input_hash:rawInputHash,
        last_attempt_id:id||record.last_attempt_id,attempt_count:attempts,
        next_retry_at:new Date(Date.now()+30000*2**Math.min(attempts-1,3)).toISOString()}
      // Keep a newer user decision intact so the next save is processed afresh.
      saveReview(paths,entry,record,{preserveInput:true,allowMalformed:true})
      return {status:'failed_retriable',error:String(error)}
    }
  }))
}

export function startGovernanceWatcher(ctx,config,paths,governance,workspace){
  const currentGovernance=typeof governance==='function'?governance:()=>governance
  const queue=createTaskQueue({delayMs:500,maxRetries:0,
    run:path=>processGovernanceDecision(ctx,config,paths,currentGovernance(),workspace,path,queue.isStopped,currentGovernance),
    onError:(error,path)=>console.error('[knowledge-evolution] 治理执行失败 | '+path,error),
  })
  const watcher=watch(paths.CONFLICTS,(_event,name)=>{
    if(!name)return
    const file=name.toString()
    if(basename(file)===file&&file.endsWith('.md'))queue.schedule(join(paths.CONFLICTS,file))
  })
  watcher.on('error',error=>console.error('[knowledge-evolution] governance watcher error',error))
  const scan=()=>{void withGovernanceLock(paths,()=>{for(const entry of readReviews(paths))if(entry.record.status!=='resolved')queue.schedule(entry.mdPath)}).catch(error=>console.error('[knowledge-evolution] 治理补扫失败',error))}
  const startup=setTimeout(scan,1200),timer=setInterval(scan,15000)
  return ()=>{queue.stop();watcher.close();clearTimeout(startup);clearInterval(timer)}
}
