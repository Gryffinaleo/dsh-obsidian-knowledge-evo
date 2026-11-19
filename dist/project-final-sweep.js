import { existsSync, readdirSync } from 'node:fs'
import { createModelStage, waitForModelStage, finishModelStage } from './model-stage.js'
import { join } from 'node:path'
import { archiveInternalSession,
  candidateEvidence, hashText, makeStringTool, makeUserMessage, nowIso, readText, rel,
  writeJsonAtomic,
} from './utils.js'
import { evolveCandidate } from './evolution.js'
import { createTaskQueue } from './task-queue.js'

const COMPLETED = new Set(['已完成','完成','已结项','结项','completed','closed'])

export function extractProjectStatus(text) {
  const m = text.match(/^##\s*当前状态\s*\r?\n([\s\S]*?)(?=\r?\n##\s|\s*$)/mu)
  if (!m) return null
  const line = m[1].split(/\r?\n/).map(v=>v.trim()).find(Boolean) || ''
  return line.replace(/^[-*]\s*/u,'').trim()
}

export function isCompletedStatus(status) {
  return typeof status === 'string' && COMPLETED.has(status.trim().toLowerCase())
}

function statePath(paths) {
  return join(paths.HISTORY,'project-final-sweep-state.json')
}
function loadState(paths) {
  const path=statePath(paths)
  if(!existsSync(path)) return {schema_version:'2.0',projects:{}}
  try{
    const data=JSON.parse(readText(path))
    if(data && typeof data==='object' && data.projects && typeof data.projects==='object') return data
  }catch{}
  return {schema_version:'2.0',projects:{}}
}
function saveState(paths,state) {
  writeJsonAtomic(statePath(paths),state)
}
function listLogs(projectDir) {
  const dir=join(projectDir,'日志')
  if(!existsSync(dir)) return []
  return readdirSync(dir,{withFileTypes:true})
    .filter(e=>e.isFile()&&e.name.toLowerCase().endsWith('.md'))
    .map(e=>join(dir,e.name))
    .sort((a,b)=>a.localeCompare(b,'zh-CN'))
}

export function buildProjectSweepSnapshot(config,paths,projectName) {
  const projectDir=join(paths.PROJECTS,projectName)
  const overviewPath=join(projectDir,'项目概况.md')
  if(!existsSync(overviewPath)) return null
  const overviewText=readText(overviewPath)
  const logs=listLogs(projectDir).map(path=>({
    path,
    relative:rel(config.vaultPath,path),
    text:readText(path),
  }))
  const fingerprint=hashText([
    hashText(overviewText),
    ...logs.map(v=>`${v.relative}:${hashText(v.text)}`)
  ].join('\n'))
  return {
    projectName,projectDir,overviewPath,overviewText,
    status:extractProjectStatus(overviewText),
    logs,fingerprint,
  }
}

export function isSweepDue(paths,project,governance=null) {
  if(!project || !isCompletedStatus(project.status)) return false
  const state=loadState(paths)
  const completed=state.projects?.[project.projectName]
  return completed?.fingerprint!==project.fingerprint ||
    (governance!==null&&completed?.governance_fingerprint!==hashText(JSON.stringify(governance)))
}

function batches(config,logs) {
  const out=[],size=Math.max(1,config.finalSweepBatchLogs)
  for(let i=0;i<logs.length;i+=size) out.push(logs.slice(i,i+size))
  return out
}

export function parseFinalSweepSubmission(payloadJson,batch,config,{requireSignals=false}={}) {
  if(typeof payloadJson!=='string')return {ok:false,reason:'payload_json 必须是 JSON 字符串'}
  let raw
  try{raw=JSON.parse(payloadJson)}catch{return {ok:false,reason:'payload_json 不是合法 JSON'}}
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return {ok:false,reason:'payload_json 解析结果必须是对象'}
  if(!Array.isArray(raw.candidates)) return {ok:false,reason:'candidates 必须是数组'}
  if(requireSignals&&!Array.isArray(raw.signals))return {ok:false,reason:'多批次扫描必须提供 signals 数组'}
  if(raw.signals!==undefined&&!Array.isArray(raw.signals))return {ok:false,reason:'signals 必须是数组'}
  if(raw.candidates.length>config.finalSweepMaxCandidatesPerBatch) return {ok:false,reason:'候选数量超过本批上限'}
  const sourceMap=new Map(batch.map(v=>[v.relative,v.text.replace(/\s+/g,'')]))
  const out=[]
  for(let i=0;i<raw.candidates.length;i++){
    const c=raw.candidates[i]
    if(!c||typeof c!=='object'||Array.isArray(c))return {ok:false,reason:`candidate[${i}] 必须是对象`}
    if(typeof c.statement!=='string')return {ok:false,reason:`candidate[${i}].statement 必须是字符串`}
    if(typeof c.reason!=='string')return {ok:false,reason:`candidate[${i}].reason 必须是字符串`}
    if(typeof c.topic!=='string')return {ok:false,reason:`candidate[${i}].topic 必须是字符串`}
    if(typeof c.confidence!=='number')return {ok:false,reason:`candidate[${i}].confidence 必须是 number，不得使用数字字符串`}
    if(!Array.isArray(c.evidence))return {ok:false,reason:`candidate[${i}].evidence 必须是数组`}
    const statement=c.statement.trim(),reason=c.reason.trim(),topic=c.topic.trim(),confidence=c.confidence,evidence=c.evidence
    if(statement.length<12)return {ok:false,reason:`candidate[${i}].statement 至少需要 12 个字符`}
    if(reason.length<6)return {ok:false,reason:`candidate[${i}].reason 至少需要 6 个字符`}
    if(!topic)return {ok:false,reason:`candidate[${i}].topic 不得为空`}
    if(!Number.isFinite(confidence)||confidence<config.minCandidateConfidence||confidence>1)return {ok:false,reason:`candidate[${i}].confidence 必须在 ${config.minCandidateConfidence} 到 1`}
    if(!evidence.length) return {ok:false,reason:`candidate[${i}] 必须至少有一条日志证据`}
    const clean=[]
    for(let j=0;j<evidence.length;j++){
      const e=evidence[j]
      if(!e||typeof e!=='object'||Array.isArray(e))return {ok:false,reason:`candidate[${i}].evidence[${j}] 必须是对象`}
      if(typeof e.source_log!=='string')return {ok:false,reason:`candidate[${i}].evidence[${j}].source_log 必须是字符串`}
      if(typeof e.excerpt!=='string')return {ok:false,reason:`candidate[${i}].evidence[${j}].excerpt 必须是字符串`}
      const source_log=e.source_log.trim()
      const excerpt=e.excerpt.replace(/\s+/g,' ').trim()
      if(!sourceMap.has(source_log)) return {ok:false,reason:`candidate[${i}] 引用了本批次之外的日志`}
      if(excerpt.length<4||!sourceMap.get(source_log).includes(excerpt.replace(/\s+/g,''))){
        return {ok:false,reason:`candidate[${i}] 证据摘录必须逐字来自对应日志`}
      }
      clean.push({source_log,excerpt})
    }
    out.push({statement,reason,topic,confidence,evidence:clean,evidence_excerpt:clean[0].excerpt})
  }
  const signals=[]
  if((raw.signals||[]).length>Math.max(config.finalSweepBatchLogs*2,config.finalSweepMaxCandidatesPerBatch))return {ok:false,reason:'signals 数量超过本批上限'}
  for(let i=0;i<(raw.signals||[]).length;i++){
    const signal=raw.signals[i]
    if(!signal||typeof signal!=='object'||Array.isArray(signal)||typeof signal.topic!=='string'||typeof signal.observation!=='string'||!Array.isArray(signal.evidence))return {ok:false,reason:`signal[${i}] 结构不合法`}
    const topic=signal.topic.trim(),observation=signal.observation.trim()
    if(!topic||topic.length>120||observation.length<8||observation.length>600||!signal.evidence.length||signal.evidence.length>4)return {ok:false,reason:`signal[${i}] 主题、观察或证据数量不合法`}
    const evidence=[]
    for(const item of signal.evidence){
      if(!item||typeof item.source_log!=='string'||typeof item.excerpt!=='string'||!sourceMap.has(item.source_log))return {ok:false,reason:`signal[${i}] 来源不在本批日志中`}
      const excerpt=item.excerpt.replace(/\s+/g,' ').trim()
      if(excerpt.length<4||excerpt.length>500||!sourceMap.get(item.source_log).includes(excerpt.replace(/\s+/g,'')))return {ok:false,reason:`signal[${i}] 证据摘录不属于来源日志或过长`}
      evidence.push({source_log:item.source_log,excerpt})
    }
    signals.push({topic,observation,evidence})
  }
  return {ok:true,value:{candidates:out,signals}}
}

function finalSweepContract(config) {
  return [
    'payload_json 必须是 JSON 字符串；解析后的完整结构为：',
    '{"candidates":[{"statement":"至少12字符的单个字符串","reason":"至少6字符的单个字符串","topic":"非空单个字符串","confidence":0.8,"evidence":[{"source_log":"本批日志完整相对路径","excerpt":"至少4字符且逐字来自该日志的单个字符串"}]}],"signals":[{"topic":"主题","observation":"尚待跨批核对的观察","evidence":[{"source_log":"本批日志完整相对路径","excerpt":"原文摘录"}]}]}',
    `candidates 必须是数组，最多 ${config.finalSweepMaxCandidatesPerBatch} 项；没有独立候选时提交空数组。`,
    '多批次项目还必须提供 signals 数组。signals 是尚未构成独立候选、但可供跨批次比较的观察；每项包含 topic、8～600 字的 observation，以及 1～4 条本批日志的真实 evidence。没有线索时使用空数组。',
    `confidence 必须是 number（不能是字符串），范围为 ${config.minCandidateConfidence} 到 1。statement、reason、topic 都必须是 string，禁止数组、对象或 null。`,
    'evidence 必须是非空对象数组；source_log 和 excerpt 都必须是 string，source_log 必须逐字等于本批日志路径。',
  ].join('\n')
}

function prompt(governance,config,project,batch,index,total) {
  const logs=batch.map((v,i)=>[
    `===== 日志 ${i+1}：${v.relative} =====`,
    v.text.slice(0,config.finalSweepMaxCharsPerLog)
  ].join('\n')).join('\n\n')
  return [
    '这是“项目结束遗漏扫描”。',
    '不要重新总结整个项目，只找日常知识编译可能漏掉、但值得长期沉淀的知识。',
    '重点关注：跨多天才能看出的规律、反复出现的问题、最终形成的方法、项目结束后才能确认的边界或例外。',
    '没有遗漏可以提交空数组。',
    '每条候选必须提供 evidence 数组，每项包含 source_log 和逐字 excerpt。',
    ...(total>1?['本项目有多个批次。即使本批没有独立知识候选，也请在 signals 中保留可能与其他批次形成规律的观察和原文证据。']:[]),
    '唯一正式输出方式是调用 knowledge_final_sweep_submit。',
    finalSweepContract(config),
    '',
    '【治理规则】',governance,
    '',
    `【项目】${project.projectName}`,
    `【状态】${project.status}`,
    `【批次】${index}/${total}`,
    '【项目概况】',project.overviewText,
    '',
    '【日志】',logs,
  ].join('\n')
}

async function extractBatch(ctx,config,governance,project,batch,index,total,workspace) {
  const sessionId=`ke-final-sweep-${Date.now()}-${Math.random().toString(36).slice(2,7)}`
  const agent=await createModelStage(ctx,config,workspace,sessionId)
  let submitted=null,attempts=0,disposeRestriction
  let disposeTool
  try{
  if(typeof agent?.ctx?.tools?.restrict!=='function'){
    throw new Error('Harness 缺少工具隔离能力，禁止启动生成式任务')
  }
  disposeRestriction=agent.ctx.tools.restrict({allow:[]})
  disposeTool=agent.ctx.tools.register(makeStringTool({
    name:'knowledge_final_sweep_submit',
    description:`这是项目结束遗漏扫描的唯一正式提交方式。\n${finalSweepContract(config)}`,
    execute(args){
      attempts++
      if(attempts>3) return 'REJECTED: 提交次数超过上限'
      const parsed=parseFinalSweepSubmission(args?.payload_json,batch,config,{requireSignals:total>1})
      if(!parsed.ok) return `REJECTED: ${parsed.reason}`
      submitted=parsed.value
      return `ACCEPTED: candidates=${submitted.candidates.length}; signals=${submitted.signals.length}`
    }
  }))
    agent.followup(makeUserMessage(prompt(governance,config,project,batch,index,total),'knowledge-evolution-plugin'))
    await waitForModelStage(agent,config,sessionId)
    if(submitted===null) throw new Error('Final Sweep Agent 未提交合法结果')
    return submitted
  }finally{
    await finishModelStage(ctx,config,sessionId,agent,disposeTool,disposeRestriction)
  }
}

async function synthesizeCrossBatch(ctx,config,governance,project,signals,sourceBatches,workspace){
  if(new Set(signals.map(v=>v.batch)).size<2)return []
  const sessionId=`ke-final-synthesis-${Date.now()}-${Math.random().toString(36).slice(2,7)}`
  const agent=await createModelStage(ctx,config,workspace,sessionId)
  let submitted=null,attempts=0,disposeRestriction
  let disposeTool
  try{
  if(typeof agent?.ctx?.tools?.restrict!=='function'){
    throw new Error('Harness 缺少工具隔离能力，禁止启动生成式任务')
  }
  disposeRestriction=agent.ctx.tools.restrict({allow:[]})
  disposeTool=agent.ctx.tools.register(makeStringTool({
    name:'knowledge_final_synthesis_submit',
    description:'跨批次遗漏综合的唯一正式提交方式。只提交 candidates 数组；每条候选的 evidence 必须来自至少两个不同批次。'+finalSweepContract(config),
    execute(args){
      attempts++
      if(attempts>3)return 'REJECTED: 提交次数超过上限'
      const parsed=parseFinalSweepSubmission(args?.payload_json,project.logs,config)
      if(!parsed.ok)return `REJECTED: ${parsed.reason}`
      const shownEvidence=new Set(signals.flatMap(signal=>signal.evidence.map(e=>JSON.stringify([e.source_log,e.excerpt]))))
      for(const candidate of parsed.value.candidates){
        if(new Set(candidate.evidence.map(e=>sourceBatches.get(e.source_log))).size<2)return 'REJECTED: 跨批次候选必须有至少两个批次的原文证据'
        if(candidate.evidence.some(e=>!shownEvidence.has(JSON.stringify([e.source_log,e.excerpt]))))return 'REJECTED: 候选只能引用已展示的跨批观察证据'
      }
      submitted=parsed.value.candidates
      return `ACCEPTED: candidates=${submitted.length}`
    }
  }))
    const promptText=[
      '这是项目结束的跨批次遗漏综合。下面是各批保留的观察与逐字来源证据。',
      '只提出必须结合至少两个批次才能成立的长期知识候选；单批候选已经单独处理。没有跨批规律时提交空 candidates。',
      '只能引用下列信号中给出的真实来源路径和原文摘录；不得编造新证据。',
      '唯一正式输出方式是调用 knowledge_final_synthesis_submit。',finalSweepContract(config),
      '【治理规则】',governance,'【项目】',project.projectName,'【项目概况】',project.overviewText,
      '【跨批观察】',JSON.stringify(signals),
    ].join('\n')
    agent.followup(makeUserMessage(promptText,'knowledge-evolution-plugin'))
    await waitForModelStage(agent,config,sessionId)
    if(submitted===null)throw new Error('跨批次综合 Agent 未提交合法结果')
    return submitted
  }finally{
    await finishModelStage(ctx,config,sessionId,agent,disposeTool,disposeRestriction)
  }
}

function dedupe(items) {
  const map=new Map()
  for(const c of items){
    const key=`${c.topic}\n${c.statement}`.replace(/\s+/g,'').toLowerCase()
    if(!map.has(key)){map.set(key,c);continue}
    const old=map.get(key)
    const merged=[...candidateEvidence(old),...candidateEvidence(c)]
    const seen=new Set(),evidence=[]
    for(const e of merged){
      const k=`${e.source_log}\n${e.excerpt}`
      if(seen.has(k))continue
      seen.add(k);evidence.push(e)
    }
    map.set(key,{...old,confidence:Math.max(old.confidence,c.confidence),evidence,evidence_excerpt:evidence[0]?.excerpt||old.evidence_excerpt})
  }
  return [...map.values()]
}

function verifyProject(config,paths,project) {
  const fresh=buildProjectSweepSnapshot(config,paths,project.projectName)
  return fresh && fresh.fingerprint===project.fingerprint
}

function snapshotForCandidate(project,candidate) {
  const first=candidateEvidence(candidate)[0]
  const log=project.logs.find(v=>v.relative===first?.source_log)||project.logs[0]
  const evidenceLogs = new Set(candidateEvidence(candidate).map(item => item.source_log))
  const extraSourceHashes = project.logs
    .filter(item => evidenceLogs.has(item.relative))
    .map(item => ({ path: item.path, relative: item.relative, hash: hashText(item.text) }))
  return {
    context:{
      projectName:project.projectName,
      projectOverviewPath:project.overviewPath,
      logPath:log?.path||project.overviewPath,
      projectOverviewRelative:'',
      logRelative:log?.relative||'',
    },
    projectOverviewText:project.overviewText,
    logText:log?.text||'',
    projectOverviewHash:hashText(project.overviewText),
    logHash:hashText(log?.text||''),
    extraSourceHashes,
  }
}

export async function runProjectFinalSweep(ctx,config,paths,governance,workspace,project,isStopped=()=>false,currentGovernance=null) {
  if(!config.finalSweepEnabled||!isSweepDue(paths,project,governance)) return {status:'skipped'}
  const governanceFingerprint=hashText(JSON.stringify(governance))
  const rulesUnchanged=()=>!currentGovernance||hashText(JSON.stringify(currentGovernance()))===governanceFingerprint
  const bs=batches(config,project.logs)
  let candidates=[],signals=[]
  const sourceBatches=new Map()
  for(let i=0;i<bs.length;i++) {
    if(isStopped()||!rulesUnchanged())throw new Error('Final Sweep 已停止或治理规则已变化')
    for(const log of bs[i])sourceBatches.set(log.relative,i)
    const result=await extractBatch(ctx,config,governance.extraction,project,bs[i],i+1,bs.length,workspace)
    candidates.push(...result.candidates)
    signals.push(...result.signals.map(signal=>({...signal,batch:i+1})))
  }
  if(bs.length>1)candidates.push(...await synthesizeCrossBatch(ctx,config,governance.extraction,project,signals,sourceBatches,workspace))
  candidates=dedupe(candidates)

  const actions=[]
  for(let i=0;i<candidates.length;i++){
    if(!verifyProject(config,paths,project)||!rulesUnchanged()) throw new Error('项目资料或治理规则在 Final Sweep 期间发生变化，本次扫描作废')
    const candidate=candidates[i]
    const snapshot=snapshotForCandidate(project,candidate)
    const {relation,plan,validation,execution}=await evolveCandidate(ctx,config,paths,governance,workspace,snapshot,candidate,()=>isStopped()||!rulesUnchanged())
    actions.push({topic:candidate.topic,relation:relation.relation,action:plan.action,validation:validation.verdict,execution:execution.status})
  }

  if(isStopped()||!verifyProject(config,paths,project)||!rulesUnchanged()) throw new Error('Final Sweep 已停止或项目资料/治理规则已变化，不记录完成状态')

  const state=loadState(paths)
  state.projects[project.projectName]={
    fingerprint:project.fingerprint,
    governance_fingerprint:governanceFingerprint,
    status:project.status,
    swept_at:nowIso(),
    log_count:project.logs.length,
    candidate_count:candidates.length,
    actions,
  }
  saveState(paths,state)
  console.log(`[knowledge-evolution] Final Sweep 完成 | project=${project.projectName} | logs=${project.logs.length} | candidates=${candidates.length}`)
  return {status:'completed',candidate_count:candidates.length,actions}
}

export function listProjects(paths) {
  if(!existsSync(paths.PROJECTS)) return []
  return readdirSync(paths.PROJECTS,{withFileTypes:true})
    .filter(e=>e.isDirectory()&&!e.name.startsWith('.'))
    .map(e=>e.name)
    .sort((a,b)=>a.localeCompare(b,'zh-CN'))
}

export function startFinalSweepScheduler(ctx,config,paths,governance,workspace) {
  if(!config.finalSweepEnabled)return {schedule(){},stop(){}}
  const currentGovernance=typeof governance==='function'?governance:()=>governance
  const queue=createTaskQueue({
    delayMs:1600,
    async run(projectName){
      const project=buildProjectSweepSnapshot(config,paths,projectName)
      const rules=currentGovernance()
      if(project&&isSweepDue(paths,project,rules))await runProjectFinalSweep(ctx,config,paths,rules,workspace,project,queue.isStopped,currentGovernance)
    },
    onError:(error,projectName)=>console.error('[knowledge-evolution] Final Sweep failed | project='+projectName,error),
  })
  const scan=()=>{
    try{for(const name of listProjects(paths))queue.schedule(name)}
    catch(error){console.error('[knowledge-evolution] Final Sweep 补扫失败',error)}
  }
  const startup=setTimeout(scan,3000)
  const reconcile=setInterval(scan,60000)
  return {
    schedule:queue.schedule,
    stop(){queue.stop();clearTimeout(startup);clearInterval(reconcile)}
  }
}
