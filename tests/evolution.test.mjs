import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { DEFAULTS } from '../dist/config.js'
import { hashText, pathsFor, ensureRuntimeDirectories, resolveLogContext, readStableSourceSnapshot, validateKnowledgeDocument, readText, hasSourceReference, writeJsonAtomic } from '../dist/utils.js'
import { parsePlan, deterministicPlan, generatePlan } from '../dist/knowledge-plan.js'
import { parseRelation, analyzeRelation } from '../dist/semantic-analysis.js'
import { extractCandidates } from '../dist/candidate.js'
import { validatePlan } from '../dist/validator.js'
import { matchGovernance } from '../dist/governance-match.js'
import { withGovernanceLock } from '../dist/governance-lock.js'
import { createModelStage, finishModelStage, stopModelStages, startModelStages, waitForModelStage } from '../dist/model-stage.js'
import { validateSourceReferences } from '../dist/source-reference.js'
import { executeEligibleAction } from '../dist/knowledge-update.js'
import { rollbackTransaction, beginTransaction, writeTransaction, recoverTransactions } from '../dist/version-history.js'
import { createTaskQueue } from '../dist/task-queue.js'
import { withEvolutionQueue } from '../dist/evolution.js'
import { processLog } from '../dist/ingest.js'
import { scanKnowledgeCorpus, retrieve } from '../dist/retrieval.js'
import { resolveWikiTarget, runHealthCheck, computeDueHealthCheck, collectHealthSnapshot, deterministicHealthIssues } from '../dist/health-check.js'
import { buildProjectSweepSnapshot, runProjectFinalSweep, isSweepDue, parseFinalSweepSubmission } from '../dist/project-final-sweep.js'
import { apply as applyPlugin } from '../dist/index.js'
import { withMockClaimAudit } from './mock-claim-audit.mjs'

function fixture(logText='今天调整了装配顺序，先定位再锁紧，重复测量结果更稳定。'){
  const vault=mkdtempSync(join(tmpdir(),'knowledge-evolution-test-'))
  const config={...DEFAULTS,vaultPath:vault,stableReadIntervalMs:1}
  const paths=pathsFor(config)
  ensureRuntimeDirectories(paths)
  mkdirSync(paths.KNOWLEDGE,{recursive:true})
  const log=join(paths.PROJECTS,'任意项目','日志','随手记录.md')
  mkdirSync(join(paths.PROJECTS,'任意项目','日志'),{recursive:true})
  writeFileSync(log,logText)
  writeFileSync(join(paths.PROJECTS,'任意项目','项目概况.md'),'一个普通项目，无固定领域要求。')
  const context=resolveLogContext(config,paths,log)
  return {config,paths,log,context,logText}
}
const document=(source,body='通过重复观察记录条件和边界，保留仍然有效的原有结论。')=>`---\ntype: knowledge\n---\n# 可复用经验\n\n${body.repeat(3)}\n\n## 来源与证据\n- [[${source}]]\n`
function harness(respond){
  const prompts=[],lifecycle=[]
  return {
    prompts,lifecycle,
    workspace:{async attachSession(){}},
    ctx:{workspaceRegistry:{async archiveSession(){lifecycle.push('archive')}},agentLoop:{async create(){
      let tool,message
      return {
        ctx:{tools:{restrict(){return ()=>lifecycle.push('restriction_disposed')},register(value){tool=value;return ()=>lifecycle.push('tool_disposed')}}},
        cancel(){lifecycle.push('cancel')},
        followup(value){message=value.content[0].text;prompts.push({tool:tool.name,text:message})},
        async whenIdle(){
          const payload=withMockClaimAudit(tool.name,await respond(tool.name,message),message)
          const result=await tool.execute({payload_json:JSON.stringify(payload)})
          assert.match(result,/^ACCEPTED/)
        }
      }
    }}}
  }
}
async function waitIdle(queue){for(let i=0;i<200&&!queue.isIdle();i++)await sleep(5);assert.equal(queue.isIdle(),true)}
const governance={extraction:'通用知识治理',relation:'通用语义分类',plan:'完整综合知识',validation:'独立核查证据'}

test('Plan and execution share document requirements and type errors remain specific',()=>{
  const relation={relation:'new_knowledge',planned_action:'CREATE_KNOWLEDGE'}
  const raw={action:'CREATE_KNOWLEDGE',target:'01Knowledge/主题.md',change_summary:'汇总可复用的观察结论',current_content_hash:'',proposed_content:document('00Projects/任意/日志/note.md')}
  assert.equal(parsePlan(JSON.stringify(raw),relation,[]).ok,true)
  raw.proposed_content=raw.proposed_content.replace('type: knowledge','title: 主题')
  assert.match(parsePlan(JSON.stringify(raw),relation,[]).reason,/type: knowledge/)
  raw.change_summary=[]
  assert.match(parsePlan(JSON.stringify(raw),relation,[]).reason,/必须是字符串/)
})

test('append commits with source link, records history, and is idempotent for extensionless wiki links',async()=>{
  const f=fixture(),snapshot=await readStableSourceSnapshot(f.config,f.context)
  const target='01Knowledge/经验.md',absolute=join(f.config.vaultPath,target)
  const before=document('00Projects/旧项目/日志/观察.md')
  mkdirSync(join(f.paths.PROJECTS,'旧项目','日志'),{recursive:true})
  writeFileSync(join(f.paths.PROJECTS,'旧项目','日志','观察.md'),'原有知识真实来源。')
  writeFileSync(absolute,before)
  const candidate={statement:'任意内容',evidence:[{source_log:f.context.logRelative,excerpt:f.logText}]}
  const relation={relation:'evidence_addition',planned_action:'APPEND_EVIDENCE',primary_target:target}
  const make=()=>deterministicPlan(f.config,snapshot,candidate,relation,[{relative:target,hash:hashText(readText(absolute))}])
  const args={...f,snapshot,candidate,relation,validation:{verdict:'pass'}}
  const first=await executeEligibleAction({...args,plan:make()})
  assert.equal(first.status,'committed')
  assert.ok(hasSourceReference(readText(absolute),f.context.logRelative))
  assert.equal((await executeEligibleAction({...args,plan:make()})).status,'noop')
  writeFileSync(absolute,readText(absolute).replace(f.context.logRelative,f.context.logRelative.replace(/\.md$/,'')))
  assert.equal(validateKnowledgeDocument(readText(absolute),[f.context.logRelative]).ok,true)
  assert.equal((await executeEligibleAction({...args,plan:make()})).status,'noop')
  const days=readdirSync(f.paths.HISTORY).filter(v=>/^\d{4}-/.test(v))
  assert.equal(readdirSync(join(f.paths.HISTORY,days[0])).length,1)
  assert.equal(readText(f.log),f.logText)
})

test('semantic write requires explicit pass and rejects stale versions',async()=>{
  const f=fixture(),snapshot=await readStableSourceSnapshot(f.config,f.context)
  const h=harness(()=>({match:false,review_id:null,reason:'这是不同阶段暴露出的不同治理问题'}))
  const target='01Knowledge/新主题.md',content=document(f.context.logRelative)
  const base={...f,ctx:h.ctx,workspace:h.workspace,snapshot,candidate:{statement:'一般知识',evidence_excerpt:f.logText},relation:{relation:'new_knowledge'},plan:{action:'CREATE_KNOWLEDGE',target,proposed_content:content}}
  assert.equal((await executeEligibleAction(base)).status,'manual_review')
  assert.equal(existsSync(join(f.config.vaultPath,target)),false)
  assert.equal((await executeEligibleAction({...base,validation:{verdict:'pass'}})).status,'committed')
  assert.equal((await executeEligibleAction({...base,plan:{...base.plan,action:'REWRITE_KNOWLEDGE',current_content_hash:'stale'},validation:{verdict:'pass'}})).status,'manual_review')
})

test('transaction journal exists before writing and rollback preserves external edits',()=>{
  const f=fixture(),target=join(f.paths.KNOWLEDGE,'事务.md')
  writeFileSync(target,'before')
  const tx=beginTransaction(f.paths,{action:'REWRITE_KNOWLEDGE',targetRelative:'01Knowledge/事务.md',targetAbsolute:target})
  writeTransaction(f.paths,tx,'after')
  const journal=JSON.parse(readText(join(f.paths.HISTORY,'pending',tx.id+'.json')))
  assert.equal(journal.before_content,'before')
  assert.equal(journal.after_content,'after')
  writeFileSync(target,'external edit')
  assert.equal(rollbackTransaction(tx,'after'),false)
  assert.equal(readText(target),'external edit')
  assert.throws(()=>beginTransaction(f.paths,{targetAbsolute:target}),/未完成事务/)
})

test('new document creation never overwrites a file created after transaction start',()=>{
  const f=fixture(),target=join(f.paths.KNOWLEDGE,'竞争.md')
  const tx=beginTransaction(f.paths,{action:'CREATE_KNOWLEDGE',targetAbsolute:target})
  writeFileSync(target,'external')
  assert.throws(()=>writeTransaction(f.paths,tx,'proposed'),/目标版本已变化/)
  assert.equal(readText(target),'external')
})

test('restart reconciles a written transaction into history without rewriting knowledge',()=>{
  const f=fixture(),target=join(f.paths.KNOWLEDGE,'恢复.md')
  const content=document(f.context.logRelative)
  const validation={verdict:'pass',claim_checks:[{claim_id:1,status:'supported',evidence:[{source_log:f.context.logRelative,quote:f.logText}]}]}
  const tx=beginTransaction(f.paths,{action:'CREATE_KNOWLEDGE',targetRelative:'01Knowledge/恢复.md',targetAbsolute:target,validation})
  writeTransaction(f.paths,tx,content)
  const result=recoverTransactions(f.config,f.paths)
  assert.equal(result.length,1);assert.equal(result[0].status,'committed')
  assert.deepEqual(result[0].validation,validation)
  assert.equal(readText(target),content)
  assert.equal(readdirSync(join(f.paths.HISTORY,'pending')).length,0)
  assert.deepEqual(recoverTransactions(f.config,f.paths),[])
})

test('confidence thresholds and conflict/replacement safety mapping remain intact',()=>{
  const f=fixture(),page={relative:'01Knowledge/经验.md',text:'用于比较的原文摘录'}
  const submit=(relation,confidence)=>parseRelation(JSON.stringify({relation,confidence,reason:'根据原文比较关系和适用边界',primary_target:page.relative,target_excerpt:page.text}),[page],f.config).value.planned_action
  assert.equal(f.config.minRelationConfidence,0.8)
  assert.equal(submit('content_refinement',0.79),'MANUAL_REVIEW')
  assert.equal(submit('content_refinement',0.8),'REWRITE_KNOWLEDGE')
  assert.equal(submit('conflict',1),'MANUAL_REVIEW')
  assert.equal(submit('replacement',1),'MANUAL_REVIEW')
})

test('new source revision arriving during processing is run again',async()=>{
  let release,started
  const gate=new Promise(r=>release=r),start=new Promise(r=>started=r)
  const revisions=[];let revision=1
  const queue=createTaskQueue({delayMs:1,run:async()=>{revisions.push(revision);started();if(revisions.length===1)await gate}})
  queue.schedule('log')
  await start
  revision=2;queue.schedule('log');release()
  await waitIdle(queue)
  assert.deepEqual(revisions,[1,2]);queue.stop()
})

test('simultaneous rescans of one unchanged log run candidate extraction once',async()=>{
  const f=fixture(),h=harness(async()=>({candidates:[]}))
  await Promise.all(Array.from({length:8},()=>processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log)))
  assert.equal(h.prompts.filter(item=>item.tool==='knowledge_candidate_submit').length,1)
  await processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log)
  assert.equal(h.prompts.filter(item=>item.tool==='knowledge_candidate_submit').length,1)
  writeFileSync(f.log,'今天补充了一个新的项目观察。')
  await processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log)
  assert.equal(h.prompts.filter(item=>item.tool==='knowledge_candidate_submit').length,2)
})

test('transient failures retry, stop prevents further retries',async()=>{
  let runs=0
  const queue=createTaskQueue({delayMs:1,retryMs:1,run:async()=>{if(++runs<3)throw new Error('temporary')}})
  queue.schedule('log');await waitIdle(queue);assert.equal(runs,3)
  queue.stop();queue.schedule('log');await sleep(10);assert.equal(runs,3)
})

test('bulk historical logs do not create unbounded concurrent model tasks',async()=>{
  let active=0,peak=0,completed=0
  const queue=createTaskQueue({delayMs:1,run:async()=>{active++;peak=Math.max(peak,active);await sleep(3);active--;completed++}})
  for(let i=0;i<12;i++)queue.schedule('log-'+i)
  await waitIdle(queue)
  assert.equal(peak,1);assert.equal(completed,12)
})

test('shared evolution queue spans model awaits and recovers after failure',async()=>{
  const order=[]
  const first=withEvolutionQueue('test-vault',async()=>{order.push('first');await sleep(10);order.push('done');throw new Error('test')})
  const second=withEvolutionQueue('test-vault',async()=>order.push('second'))
  await assert.rejects(first);await second
  assert.deepEqual(order,['first','done','second'])
})

test('automatic model stages from separate entry points share one vault lane',async()=>{
  const f=fixture(),first=harness(()=>({candidates:[]})),second=harness(()=>({candidates:[]}))
  const active=await createModelStage(first.ctx,f.config,first.workspace,'candidate-stage')
  const pending=createModelStage(second.ctx,f.config,second.workspace,'governance-plan-stage')
  await sleep(5)
  assert.equal(second.lifecycle.length,0)
  await finishModelStage(first.ctx,f.config,'candidate-stage',active)
  const next=await pending
  assert.deepEqual(first.lifecycle,['cancel','archive'])
  await finishModelStage(second.ctx,f.config,'governance-plan-stage',next)
})

test('approval card does not hold the automatic lane while waiting for a person',async()=>{
  const f=fixture(),h=harness(()=>({candidates:[]}))
  const card=await createModelStage(h.ctx,f.config,h.workspace,'approval-card',{interactive:true})
  const work=await createModelStage(h.ctx,f.config,h.workspace,'background-audit')
  await finishModelStage(h.ctx,f.config,'background-audit',work)
  await finishModelStage(h.ctx,f.config,'approval-card',card)
  assert.deepEqual(h.lifecycle,['cancel','archive','cancel','archive'])
})

test('plugin reload cancels a running model and its queued work',async()=>{
  const f=fixture(),old=harness(()=>({candidates:[]})),next=harness(()=>({candidates:[]}))
  const active=await createModelStage(old.ctx,f.config,old.workspace,'old-stage')
  const queued=assert.rejects(createModelStage(old.ctx,f.config,old.workspace,'queued-stage'),/已取消/)
  stopModelStages(old.ctx)
  await queued
  const replacement=await createModelStage(next.ctx,f.config,next.workspace,'new-stage')
  await finishModelStage(next.ctx,f.config,'new-stage',replacement)
  startModelStages(old.ctx)
  const restarted=await createModelStage(old.ctx,f.config,old.workspace,'restarted-stage')
  await finishModelStage(old.ctx,f.config,'restarted-stage',restarted)
  assert.equal(old.lifecycle.filter(v=>v==='cancel').length,2)
})

test('validator accepts a structured final result but rejects a placeholder submission',async()=>{
  const f=fixture(),snapshot=await readStableSourceSnapshot(f.config,f.context)
  const content=`---\ntype: knowledge\n---\n# 项目观察\n\n${f.logText}\n\n## 来源与证据\n- [[${f.context.logRelative}]]\n`
  let attempts=[]
  const ctx={workspaceRegistry:{async archiveSession(){}},agentLoop:{async create(){
    let tool,prompt
    return {ctx:{tools:{restrict(){return ()=>{}},register(value){tool=value;return ()=>{}}}},cancel(){},
      followup(message){prompt=message.content[0].text},async whenIdle(){
        assert.ok(tool.parameters.required.includes('claim_checks'))
        attempts.push(await tool.execute({verdict:'manual_review',reason:'测试解析连通性，稍后提交完整校验结果。',risk_flags:['测试占位']}))
        const payload=withMockClaimAudit(tool.name,{verdict:'pass',reason:'原文足以支持此页全部的项目范围内观察结论',risk_flags:[]},prompt)
        attempts.push(await tool.execute(payload))
      }}
  }}}
  const result=await validatePlan(ctx,f.config,'逐条核对',snapshot,{statement:f.logText,evidence_excerpt:f.logText},
    {relation:'new_knowledge'},
    {action:'CREATE_KNOWLEDGE',target:'01Knowledge/项目观察.md',proposed_content:content},[],{async attachSession(){}})
  assert.equal(result.verdict,'pass')
  assert.match(attempts[0],/^REJECTED/)
  assert.match(attempts[1],/^ACCEPTED/)
})

test('validator retries a malformed provider tool response once with a fresh session',async()=>{
  const f=fixture(),snapshot=await readStableSourceSnapshot(f.config,f.context)
  const content=`---\ntype: knowledge\n---\n# 项目观察\n\n${f.logText}\n\n## 来源与证据\n- [[${f.context.logRelative}]]\n`
  let created=0
  const ctx={workspaceRegistry:{async archiveSession(){}},agentLoop:{async create(){
    const attempt=++created;let tool,prompt
    return {ctx:{tools:{restrict(){return ()=>{}},register(value){tool=value;return ()=>{}}}},cancel(){},
      followup(message){prompt=message.content[0].text},async whenIdle(){
        if(attempt===1){const error=new Error('DeepSeek Messages stream: tool input is invalid JSON');error.code='MALFORMED_RESPONSE';throw error}
        const payload=withMockClaimAudit(tool.name,{verdict:'pass',reason:'原始项目日志直接支持提炼后的所有观察结论',risk_flags:[]},prompt)
        assert.match(await tool.execute(payload),/^ACCEPTED/)
      }}
  }}}
  const result=await validatePlan(ctx,f.config,'核验',snapshot,{statement:f.logText,evidence_excerpt:f.logText},
    {relation:'new_knowledge'},{action:'CREATE_KNOWLEDGE',target:'01Knowledge/项目观察.md',proposed_content:content},[],{async attachSession(){}})
  assert.equal(result.verdict,'pass')
  assert.equal(created,2)
})

test('validator retries when a provider error ends the turn without a tool submission',async()=>{
  const f=fixture(),snapshot=await readStableSourceSnapshot(f.config,f.context)
  const content=`---\ntype: knowledge\n---\n# 项目观察\n\n${f.logText}\n\n## 来源与证据\n- [[${f.context.logRelative}]]\n`
  let created=0
  const ctx={workspaceRegistry:{async archiveSession(){}},agentLoop:{async create(){
    const attempt=++created;let tool,prompt
    return {ctx:{tools:{restrict(){return ()=>{}},register(value){tool=value;return ()=>{}}}},cancel(){},
      followup(message){prompt=message.content[0].text},async whenIdle(){
        if(attempt===1)return
        const payload=withMockClaimAudit(tool.name,{verdict:'pass',reason:'原始项目日志直接支持提炼后的所有观察结论',risk_flags:[]},prompt)
        assert.match(await tool.execute(payload),/^ACCEPTED/)
      }}
  }}}
  const result=await validatePlan(ctx,f.config,'核验',snapshot,{statement:f.logText,evidence_excerpt:f.logText},
    {relation:'new_knowledge'},{action:'CREATE_KNOWLEDGE',target:'01Knowledge/项目观察.md',proposed_content:content},[],{async attachSession(){}})
  assert.equal(result.verdict,'pass')
  assert.equal(created,2)
})

test('health source links cannot traverse out of their permitted root',()=>{
  const f=fixture()
  assert.equal(resolveWikiTarget(f.config,'00Projects/../../private.md'),null)
  assert.equal(resolveWikiTarget(f.config,'00Projects/../.dsh/config.json'),null)
  assert.equal(resolveWikiTarget(f.config,f.context.logRelative),f.log)
})

test('health check recognizes an archived page consolidated into a live knowledge page',()=>{
  const f=fixture()
  const old='01Knowledge/旧评审流程.md',successor='01Knowledge/项目评审机制.md'
  const archive='.dsh/runtime/history/旧评审流程_合并前.md'
  writeFileSync(join(f.paths.KNOWLEDGE,'项目评审机制.md'),document(f.context.logRelative))
  writeFileSync(join(f.paths.HISTORY,'旧评审流程_合并前.md'),document(f.context.logRelative))
  writeJsonAtomic(join(f.paths.HISTORY,'first.json'),{status:'committed',action:'CREATE_KNOWLEDGE',target:old})
  const before=deterministicHealthIssues(f.config,f.paths,collectHealthSnapshot(f.config,f.paths)).issues
  assert.ok(before.some(issue=>issue.type==='history_target_missing'&&issue.pages.includes(old)))
  writeJsonAtomic(join(f.paths.HISTORY,'consolidation.json'),{status:'committed',action:'MANUAL_CONSOLIDATION',target:old,merged_into:successor,archived_path:archive})
  const after=deterministicHealthIssues(f.config,f.paths,collectHealthSnapshot(f.config,f.paths)).issues
  assert.ok(!after.some(issue=>issue.type==='history_target_missing'&&issue.pages.includes(old)))
})

test('small corpus comparison includes all pages; nested target is routed to review',()=>{
  const f=fixture()
  for(let i=0;i<7;i++)writeFileSync(join(f.paths.KNOWLEDGE,'页面'+i+'.md'),document(f.context.logRelative))
  assert.equal(retrieve(f.config,{topic:'任意',statement:'自由书写'},scanKnowledgeCorpus(f.config,f.paths)).length,7)
  const page={relative:'01Knowledge/子目录/经验.md',text:'原有知识内容'}
  const relation=parseRelation(JSON.stringify({relation:'content_refinement',confidence:0.95,reason:'新陈述对原有结论进行精炼',primary_target:page.relative,target_excerpt:page.text}),[page],f.config)
  assert.equal(relation.value.planned_action,'MANUAL_REVIEW')
})

test('removing a log sentence retracts unsupported knowledge even when remaining candidate is duplicate',async()=>{
  const source='申请变更后由项目负责人审批，再由评审委员会审批。\n审批通过后邮件通知项目组每位成员。'
  const f=fixture(source+'\n执行完成后还需再次交评审委员会评审。')
  const target='01Knowledge/需求变更流程.md',absolute=join(f.config.vaultPath,target)
  const before=`---\ntype: knowledge\n---\n# 需求变更流程\n\n## 核心内容\n\n本项目需求变更需提交申请，由项目负责人和评审委员会依次审批。审批通过后邮件通知项目组每位成员。执行完成后还需再次交评审委员会评审。\n\n## 来源与证据\n- [[${f.context.logRelative}]]：记录申请、审批、通知和执行后再次评审。\n`
  const after=`---\ntype: knowledge\n---\n# 需求变更流程\n\n## 核心内容\n\n本项目需求变更需提交申请，由项目负责人和评审委员会依次审批。评审委员会审批通过后，邮件通知项目组每位成员。\n\n## 来源与证据\n- [[${f.context.logRelative}]]：记录变更申请、项目负责人和评审委员会依次审批，以及通过后通知项目组全员。\n`
  writeFileSync(absolute,before)
  const statePath=join(f.paths.RUNTIME,'ingest',hashText(f.context.logRelative)+'.json')
  writeJsonAtomic(statePath,{schema_version:'2.0',source_log:f.context.logRelative,fingerprint:'prior-source-version',status:'completed',candidates:[],extraction_completed:true,next_candidate:0,results:[]})
  writeFileSync(f.log,source)
  const calls=[]
  const h=harness((name)=>{
    calls.push(name)
    if(name==='knowledge_candidate_submit')return {candidates:[{statement:'申请、两级审批与邮件通知的流程',reason:'可复用的项目流程',topic:'需求变更流程',confidence:0.9,evidence_excerpt:source.split('\n')[0]}]}
    if(name==='knowledge_relation_submit')return {relation:'duplicate',confidence:0.95,reason:'剩余日志内容与现有知识中的申请审批通知部分重复',primary_target:target,target_excerpt:'需求变更流程'}
    if(name==='knowledge_validation_submit')return calls.filter(v=>v===name).length===1
      ? {verdict:'manual_review',reason:'执行完成后再次评审的句子已从来源日志删除，现有知识页失去支持',risk_flags:['旧断言失去来源支持']}
      : {verdict:'pass',reason:'修订版只保留当前日志明确支持的申请审批与通知内容',risk_flags:[]}
    if(name==='knowledge_plan_submit')return {action:'REWRITE_KNOWLEDGE',target,current_content_hash:hashText(before),change_summary:'撤回来源日志已删除的执行后再次评审步骤',proposed_content:after}
    throw new Error(name)
  })
  await processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log)
  assert.equal(readText(absolute).trimEnd(),after.trimEnd())
  assert.deepEqual(calls,['knowledge_candidate_submit','knowledge_relation_submit','knowledge_validation_submit','knowledge_plan_submit','knowledge_validation_submit'])
  const state=JSON.parse(readText(statePath))
  assert.equal(state.results[0].action,'NO_OP')
  assert.equal(state.source_audit_results[0].status,'committed')
  const historyDir=readdirSync(f.paths.HISTORY).find(v=>/^\d{4}-\d{2}-\d{2}$/u.test(v))
  const history=JSON.parse(readText(join(f.paths.HISTORY,historyDir,readdirSync(join(f.paths.HISTORY,historyDir))[0])))
  assert.equal(history.validation.verdict,'pass')
  assert.ok(history.validation.claim_checks.length>0)
  await processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log)
  assert.equal(calls.length,5)
})

for(const [domain,logText] of [['种植','昨晚把盆栽挪到通风处，今早叶面水珠更快消退，接下来还要观察湿度变化。'],['软件','The worker recovered after a timeout. Retrying the same request ID did not create another record.']]){
  test('full ingestion with arbitrary '+domain+' notes: create, checkpoint, restart skip, rewrite',async()=>{
    const f=fixture(logText)
    const target='01Knowledge/可复用经验.md'
    let round=0,calls=0
    const h=harness((name)=>{
      calls++
      if(name==='knowledge_candidate_submit')return {candidates:[{statement:'从自然语言记录中总结可复用的方法及边界',reason:'这条经验可能适用于后续的同类情形',topic:domain,confidence:0.9,evidence_excerpt:readText(f.log)}]}
      if(name==='knowledge_relation_submit')return {relation:round?'content_refinement':'new_knowledge',confidence:0.95,reason:'结合当前候选和已有正文判断语义变化',primary_target:round?target:null,target_excerpt:round?'可复用经验':''}
      if(name==='knowledge_plan_submit')return {action:round?'REWRITE_KNOWLEDGE':'CREATE_KNOWLEDGE',target,current_content_hash:round?hashText(readText(join(f.config.vaultPath,target))):'',change_summary:'依据项目观察形成当前完整知识表述',proposed_content:document(f.context.logRelative,round?'进一步明确观察边界并保留有效结论。':'根据项目观察整理条件和可复用方法。')}
      if(name==='knowledge_validation_submit')return {verdict:'pass',reason:'日志上下文和已有知识支持当前提出的变化',risk_flags:[]}
      throw new Error(name)
    })
    await processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log)
    assert.equal(calls,4)
    const original=readText(join(f.config.vaultPath,target))
    await processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log)
    assert.equal(calls,4)
    round=1;writeFileSync(f.log,logText+'\n补充记录：观察还需要注明发生时的条件。')
    await processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log)
    assert.equal(calls,8)
    assert.notEqual(readText(join(f.config.vaultPath,target)),original)
    const validationPrompt=h.prompts.filter(p=>p.tool==='knowledge_validation_submit').at(-1).text
    assert.ok(validationPrompt.includes(readText(f.log)))
    assert.ok(validationPrompt.includes(original))
    assert.ok(h.prompts.every(p=>!p.text.includes('Phase 8')))
    const stateFiles=readdirSync(join(f.paths.RUNTIME,'ingest'))
    const state=JSON.parse(readText(join(f.paths.RUNTIME,'ingest',stateFiles[0])))
    assert.equal(state.status,'completed');assert.equal(state.next_candidate,1)
  })
}

test('governance change during validation prevents an old-rule knowledge write',async()=>{
  const f=fixture(),target='01Knowledge/规则变化.md'
  let currentRules=governance
  const h=harness(name=>{
    if(name==='knowledge_candidate_submit')return {candidates:[{statement:'先定位再锁紧有助于保持重复测量稳定',reason:'可能适用于后续类似装配流程',topic:'装配顺序',confidence:0.9,evidence_excerpt:f.logText}]}
    if(name==='knowledge_relation_submit')return {relation:'new_knowledge',confidence:0.95,reason:'当前知识库没有同主题知识页面',primary_target:null,target_excerpt:''}
    if(name==='knowledge_plan_submit')return {action:'CREATE_KNOWLEDGE',target,current_content_hash:'',change_summary:'整理装配顺序的可复用经验',proposed_content:document(f.context.logRelative)}
    currentRules={...governance,validation:'新的独立校验规则'}
    return {verdict:'pass',reason:'证据与拟议知识内容符合且没有发现冲突',risk_flags:[]}
  })
  await assert.rejects(processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log,()=>false,()=>currentRules),/已停止|规则已变化/)
  assert.equal(existsSync(join(f.config.vaultPath,target)),false)
})

test('plugin disposal stops filesystem watchers registered as Cordis effects',async()=>{
  const f=fixture()
  const skill=join(f.config.vaultPath,'.dsh','skills','dsh-obsidian-knowledge-evo')
  mkdirSync(join(skill,'references'),{recursive:true})
  writeFileSync(join(skill,'SKILL.md'),'# Governance')
  for(const name of ['knowledge-model','ingestion-rules','evidence-validation','retrieval-rules','semantic-relation','update-permissions','knowledge-rewrite','conflict-handling','health-check']){
    writeFileSync(join(skill,'references',name+'.md'),'# '+name)
  }
  let dispose
  const ctx={workspaceRegistry:{list:()=>[{path:f.config.vaultPath}]},agentLoop:{},effect(factory){dispose=factory()}}
  await applyPlugin(ctx)
  assert.equal(typeof dispose,'function')
  dispose()
  writeFileSync(f.log,f.logText+'\n关闭后新增的内容。')
  await sleep(1700)
  assert.equal(existsSync(join(f.paths.RUNTIME,'ingest',hashText(f.context.logRelative)+'.json')),false)
})

test('a failed independent validation resumes the candidate without another extraction',async()=>{
  const f=fixture();let extractions=0,validations=0
  const h=harness(name=>{
    if(name==='knowledge_candidate_submit'){extractions++;return {candidates:[{statement:'重复观察能形成可复用的经验知识',reason:'在后续项目中具有复用价值',topic:'经验',confidence:0.9,evidence_excerpt:f.logText}]}}
    if(name==='knowledge_relation_submit')return {relation:'new_knowledge',confidence:0.95,reason:'目前没有能够吸收该候选的知识',primary_target:null,target_excerpt:''}
    if(name==='knowledge_plan_submit')return {action:'CREATE_KNOWLEDGE',target:'01Knowledge/经验.md',change_summary:'建立有证据可追溯的知识页面',current_content_hash:'',proposed_content:document(f.context.logRelative)}
    if(++validations===1)throw new Error('temporary provider failure')
    return {verdict:'pass',reason:'证据与拟议知识内容符合且没有发现冲突',risk_flags:[]}
  })
  await assert.rejects(processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log),/temporary/)
  assert.equal(existsSync(join(f.paths.KNOWLEDGE,'经验.md')),false)
  const statePath=join(f.paths.RUNTIME,'ingest',hashText(f.context.logRelative)+'.json')
  assert.equal((await processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log)).skipped,true)
  writeJsonAtomic(statePath,{...JSON.parse(readText(statePath)),next_retry_at:'2000-01-01T00:00:00Z'})
  await processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log)
  assert.equal(extractions,1);assert.equal(validations,2)
  assert.ok(existsSync(join(f.paths.KNOWLEDGE,'经验.md')))
})

for(const boundary of ['idle','create','attach'])for(const stage of ['candidate','relation','plan','validation','governance-match','final-sweep','health'])test('never-'+boundary+' '+stage+' times out, cleans up and releases shared queues',async()=>{
  const f=fixture(),config={...f.config,modelStageTimeoutMs:20}
  writeFileSync(f.context.projectOverviewPath,'## 当前状态\n已完成\n')
  writeFileSync(join(f.paths.KNOWLEDGE,'测试知识.md'),document(f.context.logRelative))
  const snapshot=await readStableSourceSnapshot(config,f.context)
  const candidate={statement:'记录可复用的经验与边界',topic:'经验',evidence:[{source_log:f.context.logRelative,excerpt:f.logText}]}
  const relation={relation:'new_knowledge',planned_action:'CREATE_KNOWLEDGE',primary_target:null,reason:'当前候选需要单独的知识页面'}
  const h=harness(()=>new Promise(()=>{}))
  if(boundary==='create')h.ctx.agentLoop.create=()=>new Promise(()=>{})
  if(boundary==='attach')h.workspace.attachSession=()=>new Promise(()=>{})
  const work={
    candidate:()=>extractCandidates(h.ctx,config,governance.extraction,snapshot,h.workspace),
    relation:()=>analyzeRelation(h.ctx,config,governance.relation,snapshot,candidate,[],h.workspace),
    plan:()=>generatePlan(h.ctx,config,governance.plan,snapshot,candidate,relation,[],h.workspace),
    validation:()=>validatePlan(h.ctx,config,governance.validation,snapshot,candidate,relation,{action:'CREATE_KNOWLEDGE'},[],h.workspace),
    'governance-match':()=>matchGovernance(h.ctx,config,h.workspace,{candidate},[{review_id:'existing'}]),
    'final-sweep':()=>runProjectFinalSweep(h.ctx,config,f.paths,governance,h.workspace,buildProjectSweepSnapshot(config,f.paths,f.context.projectName)),
    health:()=>runHealthCheck(h.ctx,config,f.paths,'只读治理',h.workspace,{check_type:'baseline',period:'2026-01',report_path:join(f.paths.HEALTH,'report.md')}),
  }[stage]
  const stuck=withEvolutionQueue(config.vaultPath,()=>withGovernanceLock(f.paths,work))
  const rejection=assert.rejects(stuck,error=>error.code==='MODEL_STAGE_TIMEOUT'&&error.message.includes('20ms'))
  const next=withEvolutionQueue(config.vaultPath,()=>withGovernanceLock(f.paths,()=> 'continued'))
  await rejection;assert.equal(await next,'continued')
  assert.deepEqual(h.lifecycle,boundary==='create'?['archive']:boundary==='attach'?['cancel','archive']:['tool_disposed','cancel','restriction_disposed','archive'])
})

test('an agent arriving after create timeout is cancelled without starting abandoned work',async()=>{
  const f=fixture(),h=harness(()=>({candidates:[]})),config={...f.config,modelStageTimeoutMs:20}
  const create=h.ctx.agentLoop.create
  let deliver
  h.ctx.agentLoop.create=()=>new Promise(resolve=>{deliver=resolve})
  await assert.rejects(createModelStage(h.ctx,config,h.workspace,'late-create'),/create/)
  deliver(await create())
  await sleep(10)
  assert.deepEqual(h.lifecycle,['archive','cancel','archive']);assert.equal(h.prompts.length,0)
})

test('a late workspace attach is archived again without running an expired stage',async()=>{
  const f=fixture(),h=harness(()=>({candidates:[]})),config={...f.config,modelStageTimeoutMs:20}
  let attached
  h.workspace.attachSession=()=>new Promise(resolve=>{attached=resolve})
  await assert.rejects(createModelStage(h.ctx,config,h.workspace,'late-attach'),/attach/)
  attached();await sleep(10)
  assert.deepEqual(h.lifecycle,['cancel','archive','archive']);assert.equal(h.prompts.length,0)
})

function extraSource(f,project){
  const relative='00Projects/'+project+'/日志/观察记录.md',absolute=join(f.config.vaultPath,relative)
  mkdirSync(join(absolute,'..'),{recursive:true});writeFileSync(absolute,'不同来源的实际项目记录。')
  return relative
}

for(const exists of [false,true])test('ordinary CREATE rejects extra '+(exists?'real but unsupported':'missing')+' source without writing',async()=>{
  const f=fixture(),snapshot=await readStableSourceSnapshot(f.config,f.context)
  const extra=exists?extraSource(f,'其他项目'):'00Projects/不存在项目/日志/不存在.md'
  const candidate={statement:'可复用知识',evidence:[{source_log:f.context.logRelative,excerpt:f.logText}]}
  const target='01Knowledge/新知识.md',plan={action:'CREATE_KNOWLEDGE',target,proposed_content:document(f.context.logRelative)+'\n[['+extra+']]'}
  const result=await executeEligibleAction({...f,snapshot,candidate,plan,relation:{relation:'new_knowledge'},validation:{verdict:'pass'}})
  assert.equal(result.status,'manual_review');assert.equal(existsSync(join(f.config.vaultPath,target)),false)
  assert.equal(readdirSync(f.paths.HISTORY).length,0)
})

for(const mode of ['keep-old','remove-old','unsupported-third'])test('ordinary REWRITE enforces old plus candidate source set: '+mode,async()=>{
  const f=fixture(),snapshot=await readStableSourceSnapshot(f.config,f.context),old=extraSource(f,'原有项目')
  const target='01Knowledge/已有知识.md',absolute=join(f.config.vaultPath,target),before=document(old)
  writeFileSync(absolute,before)
  const candidate={statement:'当前新观察',evidence:[{source_log:f.context.logRelative,excerpt:f.logText}]}
  let proposed=document(f.context.logRelative)
  if(mode!=='remove-old')proposed+='\n[['+old+']]'
  if(mode==='unsupported-third')proposed+='\n[['+extraSource(f,'第三项目')+']]'
  const result=await executeEligibleAction({...f,snapshot,candidate,plan:{action:'REWRITE_KNOWLEDGE',target,current_content_hash:hashText(before),proposed_content:proposed},relation:{relation:'content_refinement',primary_target:target},validation:{verdict:'pass'}})
  assert.equal(result.status,mode==='unsupported-third'?'manual_review':'committed')
  assert.equal(readText(absolute),mode==='unsupported-third'?before:proposed)
})

test('APPEND_EVIDENCE rejects a nonexistent candidate source even with a real snapshot',async()=>{
  const f=fixture(),snapshot=await readStableSourceSnapshot(f.config,f.context),target='01Knowledge/已有知识.md'
  const before=document(f.context.logRelative);writeFileSync(join(f.config.vaultPath,target),before)
  const candidate={statement:'新增来源',evidence:[{source_log:'00Projects/缺失/日志/观察.md',excerpt:'来源不存在'}]}
  const result=await executeEligibleAction({...f,snapshot,candidate,plan:{action:'APPEND_EVIDENCE',target,current_content_hash:hashText(before)},relation:{relation:'evidence_addition',primary_target:target},validation:{verdict:'pass'}})
  assert.equal(result.status,'manual_review');assert.equal(readText(join(f.config.vaultPath,target)),before)
})

test('shared source validator handles aliases, encoded Markdown and safe candidate source_logs',async()=>{
  const f=fixture(),snapshot=await readStableSourceSnapshot(f.config,f.context),extra=extraSource(f,'other project')
  const candidate={evidence:[{source_log:f.context.logRelative,excerpt:f.logText}],source_logs:[extra]}
  const content=document(f.context.logRelative)+'\n[补充](<'+extra.replace(' ','%20')+'>)\n[['+extra.replace(/\.md$/,'')+'#详情|别名]]'
  assert.equal(validateSourceReferences({...f,snapshot,candidate,action:'CREATE_KNOWLEDGE',content}).ok,true)
  const encoded=document(f.context.logRelative)+'\n[编码来源]('+encodeURI(extra)+')'
  assert.equal(validateSourceReferences({...f,snapshot,candidate,action:'CREATE_KNOWLEDGE',content:encoded}).ok,true)
  const unauthorized=extraSource(f,'编码但未授权')
  assert.equal(validateSourceReferences({...f,snapshot,candidate,action:'CREATE_KNOWLEDGE',content:encoded+'\n[额外]('+encodeURI(unauthorized)+')'}).ok,false)
  assert.equal(validateSourceReferences({...f,snapshot,candidate,action:'CREATE_KNOWLEDGE',content:content+'\n[[00Projects/../private.md]]'}).ok,false)
})

test('provider recovers after more than eight failures without any source change',async()=>{
  const f=fixture(),h=harness(()=>{throw new Error('temporary network/provider failure')})
  const statePath=join(f.paths.RUNTIME,'ingest',hashText(f.context.logRelative)+'.json'),original=readText(f.log)
  let fingerprint
  for(let attempt=1;attempt<=10;attempt++){
    await assert.rejects(processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log),/provider/)
    const state=JSON.parse(readText(statePath));fingerprint=state.fingerprint
    assert.equal(state.status,'failed');assert.equal(state.failure_kind,'transient');assert.equal(state.failure_count,attempt)
    assert.equal(Date.parse(state.next_retry_at)-Date.parse(state.last_failed_at),Math.min(DEFAULTS.ingestRetryMaxMs,DEFAULTS.ingestRetryBaseMs*2**(attempt-1)))
    assert.equal((await processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log)).skipped,true)
    writeJsonAtomic(statePath,{...state,next_retry_at:'2000-01-01T00:00:00Z'})
  }
  const healthy=harness(()=>({candidates:[]}))
  await processLog(healthy.ctx,f.config,f.paths,governance,healthy.workspace,f.log)
  const state=JSON.parse(readText(statePath))
  assert.equal(state.status,'completed');assert.equal(state.fingerprint,fingerprint);assert.equal(readText(f.log),original)
})

test('legacy unclassified blocked state resumes capped backoff without losing its checkpoint',async()=>{
  const f=fixture(),h=harness(()=>{throw new Error('provider unavailable')})
  await assert.rejects(processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log))
  const file=join(f.paths.RUNTIME,'ingest',hashText(f.context.logRelative)+'.json'),state=JSON.parse(readText(file))
  writeJsonAtomic(file,{...state,status:'blocked',failure_kind:undefined,failure_count:8,next_retry_at:null})
  assert.equal((await processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log)).skipped,true)
  const resumed=JSON.parse(readText(file))
  assert.equal(resumed.status,'failed');assert.equal(resumed.failure_count,8);assert.equal(h.prompts.length,1)
  assert.deepEqual(resumed.candidates,state.candidates)
})

test('only explicitly identified local checkpoint corruption becomes data-blocked',async()=>{
  const f=fixture(),h=harness(()=>{throw new Error('provider unavailable')})
  await assert.rejects(processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log))
  const file=join(f.paths.RUNTIME,'ingest',hashText(f.context.logRelative)+'.json'),state=JSON.parse(readText(file))
  writeJsonAtomic(file,{...state,next_candidate:-1,next_retry_at:'2000-01-01T00:00:00Z'})
  await assert.rejects(processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log),e=>e.code==='LOCAL_STATE_INVALID')
  assert.equal(JSON.parse(readText(file)).status,'blocked')
  assert.equal((await processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log)).status,'blocked');assert.equal(h.prompts.length,1)
})

test('a stuck session archive cannot retain an evolution queue after timeout',async()=>{
  const f=fixture(),h=harness(()=>new Promise(()=>{})),config={...f.config,modelStageTimeoutMs:20}
  h.ctx.workspaceRegistry.archiveSession=()=>{h.lifecycle.push('archive');return new Promise(()=>{})}
  const snapshot=await readStableSourceSnapshot(config,f.context)
  const failure=withEvolutionQueue(config.vaultPath,()=>extractCandidates(h.ctx,config,governance.extraction,snapshot,h.workspace))
  const rejection=assert.rejects(failure,/超时/)
  const next=withEvolutionQueue(config.vaultPath,()=>42)
  await rejection;assert.equal(await next,42)
  assert.ok(h.lifecycle.includes('restriction_disposed'))
})

test('candidate timeout persists failure/backoff before reconciliation can retry',async()=>{
  const f=fixture(),h=harness(()=>new Promise(()=>{})),config={...f.config,modelStageTimeoutMs:20}
  await assert.rejects(processLog(h.ctx,config,f.paths,governance,h.workspace,f.log),/超时/)
  const state=JSON.parse(readText(join(f.paths.RUNTIME,'ingest',hashText(f.context.logRelative)+'.json')))
  assert.equal(state.status,'failed');assert.equal(state.failure_count,1);assert.match(state.last_error,/超时/)
  assert.equal((await processLog(h.ctx,config,f.paths,governance,h.workspace,f.log)).skipped,true)
  assert.equal(h.prompts.length,1)
})

for(const errorCode of ['MALFORMED_RESPONSE','MODEL_SUBMISSION_MISSING'])test(errorCode+' gets a short durable retry instead of a five-minute stall',async()=>{
  const f=fixture(),h=harness(()=>{const error=new Error(errorCode==='MALFORMED_RESPONSE'?'tool input is invalid JSON':'第二次校验 Agent 未提交合法结果');error.code=errorCode;throw error})
  const started=Date.now()
  await assert.rejects(processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log))
  const state=JSON.parse(readText(join(f.paths.RUNTIME,'ingest',hashText(f.context.logRelative)+'.json')))
  assert.equal(state.status,'failed')
  const delay=Date.parse(state.next_retry_at)-started
  assert.ok(delay>=0&&delay<45000,`retry delay was ${delay} ms`)
})

test('repeated malformed model responses never back off longer than two minutes',async()=>{
  const f=fixture(),h=harness(()=>{const error=new Error('第二次校验 Agent 未提交合法结果');error.code='MODEL_SUBMISSION_MISSING';throw error})
  const file=join(f.paths.RUNTIME,'ingest',hashText(f.context.logRelative)+'.json')
  for(const expected of [30000,60000,120000,120000]){
    await assert.rejects(processLog(h.ctx,f.config,f.paths,governance,h.workspace,f.log))
    const state=JSON.parse(readText(file))
    assert.equal(Date.parse(state.next_retry_at)-Date.parse(state.last_failed_at),expected)
    writeJsonAtomic(file,{...state,next_retry_at:'2000-01-01T00:00:00Z'})
  }
})

for(const changed of ['log','overview','governance'])test('persistent provider backoff survives reconcile/restart and resets on '+changed+' change',async()=>{
  const f=fixture(),config={...f.config,ingestRetryBaseMs:300000,ingestRetryMaxMs:600000,ingestMaxFailures:3}
  let calls=0
  const h=harness(()=>{calls++;throw new Error('provider unavailable')})
  const statePath=join(f.paths.RUNTIME,'ingest',hashText(f.context.logRelative)+'.json')
  const run=(rules=governance)=>processLog(h.ctx,config,f.paths,rules,h.workspace,f.log)
  for(let attempt=1;attempt<=3;attempt++){
    await assert.rejects(run(),/provider unavailable/)
    const saved=JSON.parse(readText(statePath))
    assert.equal(saved.failure_count,attempt);assert.ok(saved.last_failed_at&&saved.last_error)
    assert.equal(saved.extraction_completed,false)
    if(attempt<3)assert.equal(Date.parse(saved.next_retry_at)-Date.parse(saved.last_failed_at),Math.min(600000,300000*2**(attempt-1)))
    for(let scan=0;scan<5;scan++)assert.equal((await run()).skipped,true)
    assert.equal(calls,attempt)
    if(attempt<3)writeJsonAtomic(statePath,{...saved,next_retry_at:'2000-01-01T00:00:00Z'})
  }
  assert.equal(JSON.parse(readText(statePath)).status,'failed')
  let rules=governance
  if(changed==='log')writeFileSync(f.log,f.logText+'\n新的观察内容。')
  if(changed==='overview')writeFileSync(f.context.projectOverviewPath,'项目概况已有实质更新。')
  if(changed==='governance')rules={...governance,extraction:'更新后的通用治理说明'}
  const healthy=harness(()=>{calls++;return {candidates:[]}})
  await processLog(healthy.ctx,config,f.paths,rules,healthy.workspace,f.log)
  assert.equal(calls,4);assert.equal(JSON.parse(readText(statePath)).status,'completed')
  assert.equal(JSON.parse(readText(statePath)).failure_count,0)
})

test('health audit compares near-duplicate pages across batch boundaries',async()=>{
  const f=fixture()
  writeFileSync(join(f.paths.KNOWLEDGE,'第一页.md'),document(f.context.logRelative))
  writeFileSync(join(f.paths.KNOWLEDGE,'第二页.md'),document(f.context.logRelative))
  const h=harness(()=>({issues:[]}))
  await runHealthCheck(h.ctx,{...f.config,healthSemanticBatchSize:1},f.paths,'只读治理',h.workspace,{check_type:'baseline',period:'2026-01',report_path:join(f.paths.HEALTH,'report.md')})
  assert.equal(h.prompts.length,3)
  assert.ok(h.prompts[2].text.includes('第一页.md')&&h.prompts[2].text.includes('第二页.md'))
})

test('Final Sweep uses normal evolution pipeline and completion fingerprint prevents repeat model calls',async()=>{
  const f=fixture()
  writeFileSync(f.context.projectOverviewPath,'## 当前状态\n已完成\n')
  const h=harness(name=>{
    if(name==='knowledge_final_sweep_submit')return {candidates:[{statement:'项目结束观察到可复用的稳定操作方法',reason:'对后续类似项目有参考价值',topic:'方法',confidence:0.9,evidence:[{source_log:f.context.logRelative,excerpt:f.logText}]}]}
    if(name==='knowledge_relation_submit')return {relation:'new_knowledge',confidence:0.95,reason:'当前知识库没有能够承载的页面',primary_target:null,target_excerpt:''}
    if(name==='knowledge_plan_submit')return {action:'CREATE_KNOWLEDGE',target:'01Knowledge/方法.md',current_content_hash:'',change_summary:'形成来源可追溯的完整方法说明',proposed_content:document(f.context.logRelative)}
    return {verdict:'pass',reason:'原始证据支持当前拟议的知识内容',risk_flags:[]}
  })
  const project=buildProjectSweepSnapshot(f.config,f.paths,'任意项目')
  assert.equal((await runProjectFinalSweep(h.ctx,f.config,f.paths,governance,h.workspace,project)).status,'completed')
  assert.equal((await runProjectFinalSweep(h.ctx,f.config,f.paths,governance,h.workspace,project)).status,'skipped')
  assert.equal(h.prompts.length,4)
  assert.ok(existsSync(join(f.paths.KNOWLEDGE,'方法.md')))
})

test('Final Sweep combines source-backed signals across log batches',async()=>{
  const f=fixture()
  writeFileSync(f.context.projectOverviewPath,'## 当前状态\n已完成\n')
  const other='00Projects/任意项目/日志/第二条记录.md'
  const otherText='第二天再次发现先定位后锁紧能减少误差。'
  writeFileSync(join(f.config.vaultPath,other),otherText)
  const config={...f.config,finalSweepBatchLogs:1}
  const h=harness((name,prompt)=>{
    if(name==='knowledge_final_sweep_submit'){
      const second=prompt.includes(otherText)
      return {candidates:[],signals:[{topic:'操作顺序',observation:second?'第二次观察也支持操作顺序影响结果':'第一次观察发现操作顺序可能影响结果',evidence:[{source_log:second?other:f.context.logRelative,excerpt:second?otherText:f.logText}]}]}
    }
    if(name==='knowledge_final_synthesis_submit')return {candidates:[{statement:'两个时间点的观察共同表明先定位后锁紧更稳定',reason:'多篇日志共同支持可复用操作方法',topic:'操作顺序',confidence:0.9,evidence:[{source_log:f.context.logRelative,excerpt:f.logText},{source_log:other,excerpt:otherText}]}]}
    if(name==='knowledge_relation_submit')return {relation:'new_knowledge',confidence:0.95,reason:'现有知识没有能够承载该操作方法的页面',primary_target:null,target_excerpt:''}
    if(name==='knowledge_plan_submit')return {action:'CREATE_KNOWLEDGE',target:'01Knowledge/跨批方法.md',current_content_hash:'',change_summary:'形成跨批证据支持的完整方法',proposed_content:document(f.context.logRelative)+'- [['+other+']]\n'}
    return {verdict:'pass',reason:'两篇原始日志共同支持这项操作方法',risk_flags:[]}
  })
  const project=buildProjectSweepSnapshot(config,f.paths,'任意项目')
  assert.equal((await runProjectFinalSweep(h.ctx,config,f.paths,governance,h.workspace,project)).status,'completed')
  assert.ok(h.prompts.some(p=>p.tool==='knowledge_final_synthesis_submit'))
  assert.ok(existsSync(join(f.paths.KNOWLEDGE,'跨批方法.md')))
  assert.equal(isSweepDue(f.paths,project,governance),false)
  assert.equal(isSweepDue(f.paths,project,{...governance,extraction:'更新的治理规则'}),true)
})

test('Final Sweep rejects candidates below the ordinary confidence threshold',()=>{
  const f=fixture(),batch=[{relative:f.context.logRelative,text:f.logText}]
  const payload={candidates:[{statement:'这是一条尚不可靠的长期知识候选',reason:'观察次数与证据仍然不足',topic:'方法',confidence:0.2,evidence:[{source_log:f.context.logRelative,excerpt:f.logText}]}]}
  assert.match(parseFinalSweepSubmission(JSON.stringify(payload),batch,f.config).reason,/confidence/)
})

test('monthly health checks resume at the earliest missed month',()=>{
  const f=fixture()
  writeFileSync(join(f.paths.HEALTH,'知识库基线健康检查.md'),'基线报告')
  writeJsonAtomic(join(f.paths.HEALTH,'state.json'),{baseline_period:'2026-01'})
  writeFileSync(join(f.paths.HEALTH,'2026-01_知识库健康检查.md'),'一月报告')
  const due=computeDueHealthCheck(f.config,f.paths,new Date('2026-04-03T03:00:00Z'))
  assert.equal(due.period,'2026-02')
})

test('health audit detects missing Markdown-formatted project sources',()=>{
  const f=fixture()
  const broken='00Projects/任意项目/日志/缺失.md'
  writeFileSync(join(f.paths.KNOWLEDGE,'引用测试.md'),document(f.context.logRelative)+'\n[缺失来源]('+broken+')\n')
  const snapshot=collectHealthSnapshot(f.config,f.paths)
  const issues=deterministicHealthIssues(f.config,f.paths,snapshot).issues
  assert.ok(issues.some(issue=>issue.type==='broken_source'&&issue.summary.includes(broken)))
})
