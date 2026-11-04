import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { DEFAULTS, loadConfig } from '../dist/config.js'
import { pathsFor,ensureRuntimeDirectories,readText,hashText,resolveLogContext,readStableSourceSnapshot,writeJsonAtomic } from '../dist/utils.js'
import { recordManualReview } from '../dist/conflict-handler.js'
import { executeEligibleAction } from '../dist/knowledge-update.js'
import { processGovernanceDecision,startGovernanceWatcher } from '../dist/governance-runner.js'
import { parseGovernanceMatch } from '../dist/governance-match.js'
import { parseGovernanceMarkdown,readReviews,saveReview,targetOf } from '../dist/governance-store.js'
import { withGovernanceLock } from '../dist/governance-lock.js'
import { askGovernanceReview,reviewDecision } from '../dist/governance-interaction.js'
import { withMockClaimAudit } from './mock-claim-audit.mjs'

const governance={plan:'遵循通用知识治理原则。',validation:'人工方向已确定时只核查实现和技术安全。'}
function document(sources,body='当前知识保持可复用的结论，并明确记录观察条件。'){
  return '---\ntype: knowledge\n---\n# 通用经验\n\n'+body.repeat(4)+'\n\n## 来源与证据\n'+sources.map(s=>'- [['+s+']]').join('\n')+'\n'
}
function fixture(){
  const vaultPath=mkdtempSync(join(tmpdir(),'ke-rc6-governance-'))
  const config={...DEFAULTS,vaultPath,stableReadIntervalMs:1},paths=pathsFor(config)
  ensureRuntimeDirectories(paths);mkdirSync(paths.KNOWLEDGE,{recursive:true})
  const sources=['00Projects/温室试验/日志/随手观察.md','00Projects/服务维护/日志/after deployment.md']
  const texts=['今天观察到操作顺序会影响结果，应结合实际环境判断。','A retry exposed a boundary condition; further comparison is needed.']
  for(let i=0;i<sources.length;i++){
    const path=join(vaultPath,sources[i]);mkdirSync(join(path,'..'),{recursive:true});writeFileSync(path,texts[i]);writeFileSync(join(path,'../../项目概况.md'),'自由书写的普通项目背景。')
  }
  const target='01Knowledge/观察方法.md'
  writeFileSync(join(vaultPath,target),document(sources))
  return {config,paths,sources,texts,target}
}
function harness(f,{match=true,verdict='pass',onPlan=null,onValidate=null,planTransform=null}={}){
  const calls=[]
  const workspace={async attachSession(){}}
  const ctx={workspaceRegistry:{async archiveSession(){}},agentLoop:{async create(){
    let tool,prompt
    return {ctx:{tools:{restrict(){return ()=>{}},register(t){tool=t;return ()=>{}}}},
      followup(m){prompt=m.content[0].text},
      async whenIdle(){
        calls.push({name:tool.name,prompt,description:tool.description})
        let payload
        if(tool.name==='knowledge_governance_match_submit'){
          const records=JSON.parse(prompt.split('【已有事项】\n')[1])
          const incoming=JSON.parse(prompt.split('【新观察】\n')[1].split('\n【已有事项】')[0])
          const chosen=typeof match==='function'?match(records,incoming):(match?records[0]?.review_id:null)
          payload={match:!!chosen,review_id:chosen||null,reason:'根据候选需要解决的知识问题进行语义比较'}
        }else if(tool.name==='knowledge_plan_submit'){
          if(onPlan)await onPlan(prompt)
          const human=prompt.includes('【已确定的人工治理决定】\n')
          const record=human?JSON.parse(prompt.split('【已确定的人工治理决定】\n')[1].split('\n人工已经')[0]):null
          const currentTarget=prompt.match(/【当前目标】([^\n]+)/)?.[1]
          const target=record?.original_relation?.primary_target||(currentTarget&&currentTarget!=='无'?currentTarget:'01Knowledge/新经验.md')
          const rewrite=!!(record?.original_relation?.primary_target||(currentTarget&&currentTarget!=='无'))
          const sources=record?[...new Set(record.observations.flatMap(o=>o.source_logs))]:[f.sources[0]]
          payload={action:rewrite?'REWRITE_KNOWLEDGE':'CREATE_KNOWLEDGE',target,current_content_hash:rewrite?hashText(readText(join(f.config.vaultPath,target))):'',change_summary:'按照人工明确的治理方向形成当前最佳版本',proposed_content:document(sources,record?.decision_note||'按照候选方向精炼已有知识，并保留来源和适用边界。')}
          if(planTransform)payload=planTransform(payload)
        }else if(tool.name==='knowledge_validation_submit'){
          if(onValidate)await onValidate(prompt)
          const currentVerdict=typeof verdict==='function'?verdict(prompt,calls):verdict
          payload={verdict:currentVerdict,reason:currentVerdict==='pass'?'计划忠实实现人工决定且来源与技术检查符合要求':'计划未忠实实现人工决定，当前实现不能通过校验',risk_flags:[]}
        }else throw new Error('Unexpected tool '+tool.name)
        const result=await tool.execute({payload_json:JSON.stringify(withMockClaimAudit(tool.name,payload,prompt))})
        assert.match(result,/^ACCEPTED/)
      }}
  }}}
  return {ctx,workspace,calls}
}
async function observation(f,index=0,target=f.target,statement='需要明确这项经验的适用边界'){
  const path=join(f.config.vaultPath,f.sources[index]),context=resolveLogContext(f.config,f.paths,path)
  const snapshot=await readStableSourceSnapshot(f.config,context)
  return {snapshot,candidate:{statement,topic:'经验边界',evidence:[{source_log:f.sources[index],excerpt:f.texts[index]}]},
    relation:{relation:'conflict',confidence:0.92,primary_target:target,reason:'两次观察需要人工确认应采用的知识边界'},
    plan:{action:'MANUAL_REVIEW',target,change_summary:'需要人工判断知识表述'},validation:{verdict:'manual_review'},reason:'需要人工确定如何形成当前知识'}
}
async function add(f,h,index=0,target=f.target,statement){return recordManualReview(f.config,f.paths,await observation(f,index,target,statement),h)}
function record(review){return JSON.parse(readText(review.record_json))}
function decide(review,decision,note=''){
  const text=readText(review.record_markdown).replace(/^decision:.*$/mu,'decision: '+JSON.stringify(decision)).replace(/^decision_note:.*$/mu,'decision_note: '+JSON.stringify(note))
  writeFileSync(review.record_markdown,text)
}
function run(f,h,review){return processGovernanceDecision(h.ctx,f.config,f.paths,governance,h.workspace,review.record_markdown)}
function records(f){return readdirSync(f.paths.CONFLICTS).filter(v=>v.endsWith('.json')&&!v.startsWith('.'))}
function history(f){return readdirSync(f.paths.HISTORY,{withFileTypes:true}).filter(e=>e.isDirectory()&&e.name!=='pending').flatMap(d=>readdirSync(join(f.paths.HISTORY,d.name)).map(n=>JSON.parse(readText(join(f.paths.HISTORY,d.name,n))))) }
function interactiveHarness(h){
  const create=h.ctx.agentLoop.create
  h.ctx.agentLoop.create=async(sessionId,...args)=>{
    if(!sessionId.startsWith('ke-review-'))return create(sessionId,...args)
    let tool
    return {ctx:{tools:{restrict(){return ()=>{}},register(value){tool=value;return ()=>{}}}},
      followup(){queueMicrotask(()=>void tool.execute({}))},cancel(){}}
  }
}

test('governance match contract rejects wrong types, short reasons and foreign IDs',()=>{
  const existing=[{review_id:'one'}]
  assert.equal(parseGovernanceMatch(JSON.stringify({match:true,review_id:'one',reason:'这是同一个需要处理的知识问题'}),existing).ok,true)
  for(const raw of [{match:'true',review_id:'one',reason:'这是同一个需要处理的知识问题'},{match:true,review_id:'outside',reason:'这是同一个需要处理的知识问题'},{match:false,review_id:'one',reason:'这是另外一个需要处理的知识问题'},{match:false,review_id:null,reason:[]}])assert.equal(parseGovernanceMatch(JSON.stringify(raw),existing).ok,false)
})

test('interactive review approves exact proposed content and execution does not regenerate it',async()=>{
  const f=fixture(),h=harness(f),review=await add(f,h)
  const entry=readReviews(f.paths)[0]
  let presented
  const createModel=h.ctx.agentLoop.create
  interactiveHarness(h)
  h.ctx.userQuestions={async ask(request){presented=request;return {answers:[{id:'knowledge-governance',selected:['批准上述内容，仅本次写入']}]}}}
  const before=readText(join(f.config.vaultPath,f.target))
  const result=await askGovernanceReview(h.ctx,f.config,f.paths,h.workspace,entry,new AbortController().signal,()=>false,()=>governance)
  assert.equal(result.status,'decided')
  assert.equal(result.decision,'approve_exact')
  assert.match(presented.questions[0].detail,/原始证据/)
  assert.match(presented.questions[0].detail,/未通过自动校验的原因/)
  assert.match(presented.questions[0].detail,/本次方案的独立校验/)
  assert.match(presented.questions[0].detail,/批准后拟写入的完整正文/)
  assert.equal(record(review).decision,'approve_exact')
  const approved=record(review).approved_plan
  assert.equal(approved.plan_hash,result.plan_hash)
  assert.equal(readText(join(f.config.vaultPath,f.target)),before)
  h.ctx.agentLoop.create=createModel
  const executed=await run(f,h,review)
  assert.equal(executed.status,'resolved')
  assert.equal(readText(join(f.config.vaultPath,f.target)),approved.plan.proposed_content)
  assert.deepEqual(h.calls.map(c=>c.name),['knowledge_plan_submit','knowledge_validation_submit','knowledge_validation_submit'])
  assert.match(h.calls[2].prompt,/人工已审阅并批准本次目标与完整拟写入正文/)
  assert.equal(history(f)[0].human_decision.decision,'approve_exact')
})

test('interactive review does not offer approval when independent evidence check fails',async()=>{
  const f=fixture(),h=harness(f,{verdict:'manual_review'}),review=await add(f,h)
  interactiveHarness(h)
  let choices
  h.ctx.userQuestions={async ask(request){choices=request.questions[0].options.map(item=>item.label);return {answers:[{id:'knowledge-governance',selected:['暂缓处理']}]}}}
  const result=await askGovernanceReview(h.ctx,f.config,f.paths,h.workspace,readReviews(f.paths)[0],new AbortController().signal,()=>false,()=>governance)
  assert.equal(result.status,'validation_failed')
  assert.match(result.reason,/独立校验未通过/)
  assert.equal(choices,undefined)
  assert.deepEqual(h.calls.map(call=>call.name),['knowledge_plan_submit','knowledge_validation_submit','knowledge_plan_submit','knowledge_validation_submit'])
  assert.equal(record(review).status,'pending')
})

test('a failed proposal is revised and only its validated replacement offers approval',async()=>{
  const f=fixture(),reviewHarness=harness(f,{verdict:(_prompt,calls)=>calls.filter(call=>call.name==='knowledge_validation_submit').length===1?'manual_review':'pass',
    planTransform:((count=0)=>plan=>({...plan,proposed_content:document(f.sources,++count===1?'尚未修订的错误表达。':'只保留来源已核对的观察结论。')}))()})
  const review=await add(f,reviewHarness)
  interactiveHarness(reviewHarness)
  let options
  reviewHarness.ctx.userQuestions={async ask(request){options=request.questions[0].options.map(item=>item.label);return {answers:[{id:'knowledge-governance',selected:['批准上述内容，仅本次写入']}]}}}
  const result=await askGovernanceReview(reviewHarness.ctx,f.config,f.paths,reviewHarness.workspace,readReviews(f.paths)[0],new AbortController().signal,()=>false,()=>governance)
  assert.equal(result.status,'decided')
  assert.ok(options.includes('批准上述内容，仅本次写入'))
  assert.deepEqual(reviewHarness.calls.map(call=>call.name),['knowledge_plan_submit','knowledge_validation_submit','knowledge_plan_submit','knowledge_validation_submit'])
  assert.match(reviewHarness.calls[2].prompt,/独立校验后的唯一一次修订/)
  assert.match(record(review).approved_plan.plan.proposed_content,/只保留来源已核对的观察结论/)
})

test('interactive review never applies an answer to a changed review',async()=>{
  const f=fixture(),h=harness(f),review=await add(f,h),entry=readReviews(f.paths)[0]
  let answer
  interactiveHarness(h)
  h.ctx.userQuestions={ask:()=>new Promise(resolve=>{answer=resolve})}
  const pending=askGovernanceReview(h.ctx,f.config,f.paths,h.workspace,entry,new AbortController().signal,()=>false,()=>governance)
  while(!answer)await sleep(1)
  await withGovernanceLock(f.paths,async()=>{
    const fresh=readReviews(f.paths)[0]
    saveReview(f.paths,fresh,{...fresh.record,candidate:{...fresh.record.candidate,statement:'新的观察改变了待评审方向'}},{preserveInput:false})
  })
  answer({answers:[{id:'knowledge-governance',selected:['批准上述内容，仅本次写入']}]})
  assert.equal((await pending).status,'stale')
  assert.equal(record(review).decision,'')
})

for(const changed of ['source','knowledge'])test('interactive exact approval becomes stale when '+changed+' changes while the card is open',async()=>{
  const f=fixture(),h=harness(f),review=await add(f,h),entry=readReviews(f.paths)[0]
  let answer
  interactiveHarness(h)
  h.ctx.userQuestions={ask:()=>new Promise(resolve=>{answer=resolve})}
  const pending=askGovernanceReview(h.ctx,f.config,f.paths,h.workspace,entry,new AbortController().signal,()=>false,()=>governance)
  while(!answer)await sleep(1)
  const path=changed==='source'?join(f.config.vaultPath,f.sources[0]):join(f.config.vaultPath,f.target)
  writeFileSync(path,readText(path)+'\n新增内容')
  answer({answers:[{id:'knowledge-governance',selected:['批准上述内容，仅本次写入']}]})
  assert.equal((await pending).status,'stale')
  assert.equal(record(review).decision,'')
  assert.equal(history(f).length,0)
})

test('approved exact plan is not written after its target changes before execution',async()=>{
  const f=fixture(),h=harness(f),review=await add(f,h),entry=readReviews(f.paths)[0]
  interactiveHarness(h)
  h.ctx.userQuestions={async ask(){return {answers:[{id:'knowledge-governance',selected:['批准上述内容，仅本次写入']}]}}}
  assert.equal((await askGovernanceReview(h.ctx,f.config,f.paths,h.workspace,entry,new AbortController().signal,()=>false,()=>governance)).status,'decided')
  const path=join(f.config.vaultPath,f.target),changed=readText(path)+'\n审批后其他人修改了目标'
  writeFileSync(path,changed)
  const model=harness(f)
  const result=await run(f,model,review)
  assert.equal(result.status,'pending')
  assert.equal(result.stale,true)
  assert.equal(record(review).decision,'')
  assert.equal(readText(path),changed)
  assert.equal(history(f).length,0)
})

test('interactive revision request prepares another exact proposal without writing the first',async()=>{
  const f=fixture(),h=harness(f),review=await add(f,h),before=readText(join(f.config.vaultPath,f.target))
  interactiveHarness(h)
  let asks=0
  h.ctx.userQuestions={async ask(){
    asks++
    return {answers:[{id:'knowledge-governance',selected:asks===1?[]:['批准上述内容，仅本次写入'],
      ...(asks===1?{custom:'只保留原始日志能够支持的结论'}:{})}]}
  }}
  const first=await askGovernanceReview(h.ctx,f.config,f.paths,h.workspace,readReviews(f.paths)[0],new AbortController().signal,()=>false,()=>governance)
  assert.equal(first.status,'revision_requested')
  assert.equal(record(review).decision,'')
  assert.equal(readText(join(f.config.vaultPath,f.target)),before)
  assert.equal(history(f).length,0)
  const second=await askGovernanceReview(h.ctx,f.config,f.paths,h.workspace,readReviews(f.paths)[0],new AbortController().signal,()=>false,()=>governance)
  assert.equal(second.decision,'approve_exact')
  assert.equal(asks,2)
  assert.match(record(review).approved_plan.plan.proposed_content,/只保留原始日志能够支持的结论/)
})

test('interactive rejection keeps existing knowledge and resolves without a write',async()=>{
  const f=fixture(),h=harness(f),review=await add(f,h),before=readText(join(f.config.vaultPath,f.target))
  interactiveHarness(h)
  h.ctx.userQuestions={async ask(){return {answers:[{id:'knowledge-governance',selected:['不纳入知识库']}]}}}
  const answer=await askGovernanceReview(h.ctx,f.config,f.paths,h.workspace,readReviews(f.paths)[0],new AbortController().signal,()=>false,()=>governance)
  assert.equal(answer.decision,'keep_current')
  const result=await run(f,h,review)
  assert.equal(result.final_action,'NO_OP')
  assert.equal(readText(join(f.config.vaultPath,f.target)),before)
  assert.equal(history(f).length,0)
})

test('approve_exact typed into Markdown without a card-bound plan cannot write',async()=>{
  const f=fixture(),h=harness(f),review=await add(f,h),before=readText(join(f.config.vaultPath,f.target))
  decide(review,'approve_exact')
  const result=await run(f,h,review)
  assert.equal(result.status,'failed_retriable')
  assert.match(record(review).last_error,/缺少已审批的完整方案/)
  assert.equal(readText(join(f.config.vaultPath,f.target)),before)
  assert.equal(history(f).length,0)
})

test('interactive review maps only explicit answers to decisions',()=>{
  assert.deepEqual(reviewDecision({answers:[{id:'knowledge-governance',selected:['暂缓处理']}]}),{decision:'defer',decision_note:''})
  assert.deepEqual(reviewDecision({answers:[{id:'knowledge-governance',selected:[],custom:'仅保留本项目已有证据'}]}),{decision:'revision_request',decision_note:'仅保留本项目已有证据'})
  assert.equal(reviewDecision({answers:[{id:'knowledge-governance',selected:[]}]}),null)
})

test('missing UI question service leaves a pending review available in Markdown',async()=>{
  const f=fixture(),h=harness(f),review=await add(f,h)
  const result=await askGovernanceReview(h.ctx,f.config,f.paths,h.workspace,readReviews(f.paths)[0],new AbortController().signal)
  assert.equal(result.status,'unavailable')
  assert.equal(record(review).status,'pending')
  assert.equal(record(review).decision,'')
})

test('same target and same problem from different project logs merge into one review',async()=>{
  const f=fixture(),h=harness(f)
  const a=await add(f,h),b=await add(f,h,1,f.target,'Another wording for the same unresolved issue')
  assert.equal(a.review_id,b.review_id);assert.equal(records(f).length,1)
  const saved=record(a)
  assert.equal(saved.occurrence_count,2);assert.equal(saved.source_logs.length,2);assert.equal(saved.evidence.length,2);assert.equal(saved.observations.length,2)
  assert.equal(readdirSync(f.paths.CONFLICTS).filter(v=>v.endsWith('.md')).length,1)
})

test('same target but two semantic problems get distinct review IDs',async()=>{
  const f=fixture(),h=harness(f,{match:false})
  const a=await add(f,h),b=await add(f,h,1)
  assert.notEqual(a.review_id,b.review_id);assert.equal(records(f).length,2)
})

test('similar topics on different targets never merge or enter the same match set',async()=>{
  const f=fixture(),h=harness(f)
  writeFileSync(join(f.config.vaultPath,'01Knowledge/另一主题.md'),document(f.sources))
  const a=await add(f,h),b=await add(f,h,1,'01Knowledge/另一主题.md')
  assert.notEqual(a.review_id,b.review_id);assert.equal(h.calls.length,0)
})

test('resolved issue reappears as a new review with reopened_from; old record stays untouched',async()=>{
  const f=fixture(),h=harness(f),a=await add(f,h)
  decide(a,'keep_current','人工确认现有结论应继续保持。');await run(f,h,a)
  const original=readText(a.record_json),b=await add(f,h,1)
  assert.notEqual(a.review_id,b.review_id);assert.equal(record(b).reopened_from,a.review_id)
  assert.equal(readText(a.record_json),original)
})

test('approve_candidate regenerates Plan, validates, writes knowledge and history, then resolves',async()=>{
  const f=fixture(),h=harness(f),a=await add(f,h),before=readText(join(f.config.vaultPath,f.target))
  decide(a,'approve_candidate')
  const result=await run(f,h,a),saved=record(a)
  assert.equal(result.status,'resolved');assert.notEqual(readText(join(f.config.vaultPath,f.target)),before)
  assert.equal(saved.final_action,'REWRITE_KNOWLEDGE');assert.ok(saved.history_id);assert.ok(saved.decided_at&&saved.resolved_at)
  assert.deepEqual(h.calls.map(c=>c.name),['knowledge_plan_submit','knowledge_validation_submit'])
  assert.ok(h.calls[1].prompt.includes('禁止重新否定人工决定本身'))
  assert.equal(history(f)[0].human_decision.review_id,a.review_id)
  assert.equal(history(f)[0].transaction_id,saved.history_id)
})

test('approve_candidate without an existing target creates a validated new page',async()=>{
  const f=fixture(),h=harness(f),a=await add(f,h,0,null)
  decide(a,'approve_candidate')
  assert.equal((await run(f,h,a)).status,'resolved')
  assert.equal(record(a).final_action,'CREATE_KNOWLEDGE')
  assert.ok(existsSync(join(f.paths.KNOWLEDGE,'新经验.md')))
})

test('CREATE validation routed to manual review can be approved and created',async()=>{
  const f=fixture(),h=harness(f),data=await observation(f,0,null)
  data.relation={relation:'new_knowledge',confidence:0.95,primary_target:null,planned_action:'CREATE_KNOWLEDGE',reason:'当前知识库没有合适的承载页面'}
  data.plan={action:'CREATE_KNOWLEDGE',target:'01Knowledge/新经验.md',current_content_hash:null,change_summary:'形成一个新的可复用经验',proposed_content:document([f.sources[0]])}
  data.validation={verdict:'manual_review',reason:'自动证据判断需要人工确认'}
  const review=await executeEligibleAction({config:f.config,paths:f.paths,snapshot:data.snapshot,candidate:data.candidate,relation:data.relation,plan:data.plan,validation:data.validation,
    onManualReview:details=>recordManualReview(f.config,f.paths,details,h)})
  assert.equal(record(review).target,null)
  decide(review,'approve_candidate')
  assert.equal((await run(f,h,review)).status,'resolved')
  assert.equal(record(review).final_action,'CREATE_KNOWLEDGE')
  assert.ok(existsSync(join(f.paths.KNOWLEDGE,'新经验.md')))
  assert.equal(targetOf({target:'01Knowledge/尚未创建.md',relation:{relation:'new_knowledge',primary_target:null},plan:{action:'CREATE_KNOWLEDGE'}}),null)
})

test('structurally damaged review records stop queue scans',()=>{
  const f=fixture()
  writeFileSync(join(f.paths.CONFLICTS,'review__damaged.json'),'{}')
  assert.throws(()=>readReviews(f.paths),/治理记录结构损坏/)
})

test('invalid JSON configuration stops automatic startup rather than resetting thresholds',()=>{
  const f=fixture()
  const path=join(f.config.vaultPath,'.dsh','knowledge-evolution.config.json')
  writeFileSync(path,'{invalid')
  assert.throws(()=>loadConfig(f.config.vaultPath),/配置文件无效/)
  writeFileSync(path,JSON.stringify({minCreateConfidence:'strict'}))
  assert.throws(()=>loadConfig(f.config.vaultPath),/配置文件无效/)
})

test('keep_current resolves with reason and time, without knowledge mutation or model calls',async()=>{
  const f=fixture(),h=harness(f),a=await add(f,h),before=readText(join(f.config.vaultPath,f.target))
  decide(a,'keep_current','现有表述已经准确覆盖所讨论的情况。')
  assert.equal((await run(f,h,a)).status,'resolved')
  assert.equal(readText(join(f.config.vaultPath,f.target)),before);assert.equal(h.calls.length,0);assert.equal(history(f).length,0)
  assert.equal(record(a).decision_note,'现有表述已经准确覆盖所讨论的情况。');assert.ok(record(a).resolved_at)
})

test('custom natural-language decision reaches both Plan and implementation Validator',async()=>{
  const f=fixture(),h=harness(f),a=await add(f,h),note='保留原来的经验，并清楚说明观察结论只适用于已记录的条件。'
  decide(a,'custom',note)
  assert.equal((await run(f,h,a)).status,'resolved')
  assert.ok(h.calls.every(c=>c.prompt.includes(note)))
  assert.ok(readText(join(f.config.vaultPath,f.target)).includes(note))
})

for(const decision of ['', 'defer'])test('empty/defer decision stays pending without execution: '+decision,async()=>{
  const f=fixture(),h=harness(f),a=await add(f,h)
  decide(a,decision)
  assert.equal((await run(f,h,a)).status,'pending');assert.equal(h.calls.length,0);assert.equal(history(f).length,0)
})

for(const [decision,note] of [['invalid','任意说明'],['custom',''],['keep_current','']])test('invalid or incomplete human input never modifies knowledge: '+decision,async()=>{
  const f=fixture(),h=harness(f),a=await add(f,h),before=readText(join(f.config.vaultPath,f.target))
  decide(a,decision,note)
  assert.equal((await run(f,h,a)).status,'failed_retriable')
  assert.equal(record(a).resolved_at,null);assert.ok(record(a).last_error)
  assert.equal(readText(join(f.config.vaultPath,f.target)),before);assert.equal(h.calls.length,0)
  assert.equal((await run(f,h,a)).skipped,true)
})

test('failed implementation validation preserves pending review and does not open another review',async()=>{
  const f=fixture(),h=harness(f,{verdict:'reject'}),a=await add(f,h),before=readText(join(f.config.vaultPath,f.target))
  decide(a,'approve_candidate')
  assert.equal((await run(f,h,a)).status,'failed_retriable');assert.equal(record(a).resolved_at,null)
  assert.equal(readText(join(f.config.vaultPath,f.target)),before);assert.equal(history(f).length,0);assert.equal(records(f).length,1)
})

test('resolved Markdown repeatedly saved cannot execute again',async()=>{
  const f=fixture(),h=harness(f),a=await add(f,h)
  decide(a,'approve_candidate');await run(f,h,a)
  for(let i=0;i<3;i++){
    writeFileSync(a.record_markdown,readText(a.record_markdown).replace(/^status:.*$/mu,'status: pending'))
    assert.equal((await run(f,h,a)).skipped,true)
  }
  assert.equal(h.calls.length,2);assert.equal(history(f).length,1)
})

test('concurrent observations merge atomically without lost source logs/counts',async()=>{
  const f=fixture(),h=harness(f),inputs=await Promise.all([observation(f),observation(f,1)])
  const [a,b]=await Promise.all(inputs.map(data=>recordManualReview(f.config,f.paths,data,h)))
  assert.equal(a.review_id,b.review_id);assert.equal(record(a).occurrence_count,2);assert.equal(record(a).source_logs.length,2)
})

test('two reviews concurrently receive new observations and decisions without losing state',async()=>{
  const f=fixture(),h=harness(f,{match:false})
  const a=await add(f,h),b=await add(f,h,1)
  const ha=harness(f,{match:()=>a.review_id}),hb=harness(f,{match:()=>b.review_id})
  decide(a,'keep_current','人工决定保留当前已验证的知识。');decide(b,'keep_current','另一个问题暂不需要改变当前内容。')
  const [da,db]=await Promise.all([observation(f,1),observation(f,0)])
  await Promise.all([recordManualReview(f.config,f.paths,da,ha),recordManualReview(f.config,f.paths,db,hb),run(f,h,a),run(f,h,b)])
  for(const review of [a,b]){const saved=record(review);assert.equal(saved.status,'resolved');assert.equal(saved.occurrence_count,2);assert.equal(saved.source_logs.length,2)}
})

test('changing decision to defer during Plan generation prevents writing',async()=>{
  const f=fixture();let a
  const h=harness(f,{onPlan:()=>decide(a,'defer','先等后续观察。')})
  a=await add(f,h);decide(a,'approve_candidate')
  const before=readText(join(f.config.vaultPath,f.target))
  assert.equal((await run(f,h,a)).status,'failed_retriable')
  assert.equal(record(a).decision,'defer');assert.equal(readText(join(f.config.vaultPath,f.target)),before)
  assert.equal((await run(f,h,a)).status,'pending')
})

test('missing or changed original evidence cannot be overridden by human approval',async()=>{
  const f=fixture(),h=harness(f),a=await add(f,h)
  writeFileSync(join(f.config.vaultPath,f.sources[0]),'原始记录已被改为完全不同的内容。')
  decide(a,'approve_candidate')
  assert.equal((await run(f,h,a)).status,'failed_retriable');assert.equal(h.calls.length,0);assert.equal(history(f).length,0)
})

test('committed history recovers a lost resolution update without a second write',async()=>{
  const f=fixture(),h=harness(f),a=await add(f,h)
  decide(a,'approve_candidate');await run(f,h,a)
  const saved=record(a);writeJsonAtomic(a.record_json,{...saved,status:'processing',resolved_at:null,history_id:null})
  assert.equal((await run(f,h,a)).recovered,true)
  assert.equal(h.calls.length,2);assert.equal(history(f).length,1);assert.equal(record(a).status,'resolved')
})

test('legacy JSON/Markdown filenames remain usable and fields are added on decision',async()=>{
  const f=fixture(),h=harness(f),data=await observation(f)
  const legacy={schema_version:'2.0',review_id:'0123456789abcdef',status:'pending',created_at:new Date().toISOString(),occurrence_count:1,project:'温室试验',source_log:f.sources[0],source_logs:[f.sources[0]],candidate:data.candidate,relation:data.relation,plan:data.plan,reason:data.reason}
  const a={record_json:join(f.paths.CONFLICTS,'旧项目__0123456789abcdef.json'),record_markdown:join(f.paths.CONFLICTS,'旧项目__0123456789abcdef.md')}
  writeJsonAtomic(a.record_json,legacy)
  writeFileSync(a.record_markdown,'---\nstatus: pending\nreview_id: 0123456789abcdef\ndecision: keep_current\ndecision_note: "已有知识无需改变。"\n---\n旧版人工治理记录\n')
  assert.equal((await run(f,h,a)).status,'resolved');assert.equal(records(f).length,1);assert.ok(record(a).decided_at)
})

test('frontmatter supports multiline natural-language notes and rejects duplicate control fields',()=>{
  const parsed=parseGovernanceMarkdown('---\nreview_id: x\nstatus: pending\ndecision: custom\ndecision_note: |\n  保留原有结论。\n  补充观察条件。\n---\n')
  assert.equal(parsed.decision_note,'保留原有结论。\n补充观察条件。')
  assert.throws(()=>parseGovernanceMarkdown('---\ndecision: defer\ndecision: custom\n---\n'),/重复/)
})

test('merge keeps the saved human decision and migrates legacy evidence/count fields',async()=>{
  const f=fixture(),h=harness(f),a=await add(f,h),old=record(a)
  delete old.occurrence_count;delete old.source_logs;delete old.evidence;delete old.observations
  old.candidate={...old.candidate,evidence:undefined,evidence_excerpt:f.texts[0]}
  writeJsonAtomic(a.record_json,old)
  decide(a,'custom','只按当前已确认的观察边界重写。')
  await add(f,h,1)
  const saved=record(a)
  assert.equal(saved.decision,'custom');assert.equal(saved.decision_note,'只按当前已确认的观察边界重写。')
  assert.equal(saved.occurrence_count,2);assert.equal(saved.source_logs.length,2);assert.equal(saved.evidence.length,2)
})

for(const malformed of ['duplicate','changed_id'])test('malformed control fields are preserved and failure is recorded: '+malformed,async()=>{
  const f=fixture(),h=harness(f),a=await add(f,h)
  decide(a,'approve_candidate')
  const broken=malformed==='duplicate'?readText(a.record_markdown).replace('decision:','decision: defer\ndecision:'):readText(a.record_markdown).replace(a.review_id,'changed-id')
  writeFileSync(a.record_markdown,broken)
  assert.equal((await run(f,h,a)).status,'failed_retriable');assert.ok(record(a).last_error)
  assert.equal(readText(a.record_markdown),broken);assert.equal(h.calls.length,0);assert.equal(history(f).length,0)
})

test('repeated failed decisions have bounded retries and a corrected note starts a fresh attempt',async()=>{
  const f=fixture(),h=harness(f,{verdict:'reject'}),a=await add(f,h)
  decide(a,'custom','本次决定保留全部可验证的适用边界。')
  for(let i=1;i<=3;i++){
    if(i>1)writeJsonAtomic(a.record_json,{...record(a),next_retry_at:'2000-01-01T00:00:00Z'})
    assert.equal((await run(f,h,a)).status,'failed_retriable');assert.equal(record(a).attempt_count,i)
  }
  writeJsonAtomic(a.record_json,{...record(a),next_retry_at:'2000-01-01T00:00:00Z'})
  assert.equal((await run(f,h,a)).skipped,true);assert.equal(h.calls.length,6)
  decide(a,'keep_current','重新考虑后暂时保留当前已验证的知识。')
  assert.equal((await run(f,h,a)).status,'resolved');assert.equal(history(f).length,0)
})

for(const decision of ['custom','approve_candidate'])test('new project evidence revives exhausted '+decision+' without editing the human decision',async()=>{
  const f=fixture(),failed=harness(f,{verdict:'reject'}),a=await add(f,failed)
  decide(a,decision,'保留已确认的治理方向，结合累计来源完善当前知识。')
  for(let i=0;i<3;i++){
    if(i)writeJsonAtomic(a.record_json,{...record(a),next_retry_at:'2000-01-01T00:00:00Z'})
    assert.equal((await run(f,failed,a)).status,'failed_retriable')
  }
  const exhausted=record(a)
  assert.equal(exhausted.attempt_count,3)
  await add(f,failed)
  assert.equal(record(a).attempt_count,3);assert.equal(record(a).status,'failed_retriable')
  assert.equal(record(a).observations.length,1)
  assert.equal((await run(f,failed,a)).skipped,true)
  const healthy=harness(f)
  const stop=startGovernanceWatcher(healthy.ctx,f.config,f.paths,governance,healthy.workspace)
  try{
    const merged=await add(f,healthy,1),pending=record(a)
    assert.equal(merged.review_id,a.review_id);assert.equal(pending.status,'pending');assert.equal(pending.attempt_count,0)
    assert.equal(pending.next_retry_at,null);assert.equal(pending.failed_input_hash,null)
    for(const key of ['decision','decision_note','decided_at','decision_history'])assert.deepEqual(pending[key],exhausted[key])
    assert.equal(pending.source_logs.length,2);assert.equal(pending.evidence.length,2)
    for(let i=0;i<120&&record(a).status!=='resolved';i++)await sleep(50)
    const saved=record(a)
    assert.equal(saved.status,'resolved');assert.equal(saved.attempt_count,1)
    assert.equal(saved.decided_at,exhausted.decided_at);assert.equal(saved.decision_history.length,4)
    assert.equal(history(f).length,1)
  }finally{stop()}
})

test('a target changed during independent validation is never overwritten',async()=>{
  const f=fixture(),external=document(f.sources,'用户在校验期间修改了当前知识。')
  const h=harness(f,{onValidate:()=>writeFileSync(join(f.config.vaultPath,f.target),external)}),a=await add(f,h)
  decide(a,'approve_candidate')
  assert.equal((await run(f,h,a)).status,'failed_retriable')
  assert.equal(readText(join(f.config.vaultPath,f.target)),external);assert.equal(history(f).length,0)
})

test('governance Plan timeout records failed_retriable and releases the next review',async()=>{
  const f=fixture(),h=harness(f,{match:false,onPlan:()=>new Promise(()=>{})})
  f.config.modelStageTimeoutMs=20
  const a=await add(f,h),b=await add(f,h,1)
  decide(a,'approve_candidate');decide(b,'keep_current','另一个问题的决定仍应正常执行。')
  const [failed,completed]=await Promise.all([run(f,h,a),run(f,h,b)])
  assert.equal(failed.status,'failed_retriable');assert.match(record(a).last_error,/超时/)
  assert.equal(record(a).attempt_count,1);assert.equal(completed.status,'resolved');assert.equal(history(f).length,0)
})

test('invented extra sources with spaces in Markdown links prevent approved writes',async()=>{
  const f=fixture(),h=harness(f,{planTransform:p=>({...p,proposed_content:p.proposed_content+'\n[额外来源](<00Projects/other project/日志/not real.md>)'})}),a=await add(f,h)
  decide(a,'approve_candidate')
  assert.equal((await run(f,h,a)).status,'failed_retriable');assert.match(record(a).last_error,/来源不存在/)
  assert.equal(h.calls.length,1);assert.equal(history(f).length,0)
})

test('human approval rejects a real third-project source through the shared source policy',async()=>{
  const f=fixture(),source='00Projects/额外项目/日志/记录.md',absolute=join(f.config.vaultPath,source)
  mkdirSync(join(absolute,'..'),{recursive:true});writeFileSync(absolute,'真实存在但没有纳入这次候选的项目记录。')
  const h=harness(f,{planTransform:p=>({...p,proposed_content:p.proposed_content+'\n[['+source+']]'})}),a=await add(f,h)
  const before=readText(join(f.config.vaultPath,f.target))
  decide(a,'approve_candidate')
  assert.equal((await run(f,h,a)).status,'failed_retriable');assert.match(record(a).last_error,/未经候选证据/)
  assert.equal(readText(join(f.config.vaultPath,f.target)),before);assert.equal(history(f).length,0)
})

test('unavailable match isolation fails closed instead of creating a duplicate review',async()=>{
  const f=fixture(),h=harness(f);await add(f,h)
  const broken={workspace:h.workspace,ctx:{agentLoop:{async create(){return {ctx:{tools:{}}}}}}}
  await assert.rejects(()=>add(f,broken,1),/工具隔离/)
  assert.equal(records(f).length,1)
})

test('interrupted pair journal is recovered under the shared lock',async()=>{
  const f=fixture(),h=harness(f),a=await add(f,h),saved=record(a)
  await withGovernanceLock(f.paths,()=>{
    const entry=readReviews(f.paths)[0]
    const next={...saved,occurrence_count:2}
    writeJsonAtomic(join(f.paths.CONFLICTS,'.governance-tx-test.json'),{file:entry.file,record:next,markdown:readText(entry.mdPath).replace('occurrence_count: 1','occurrence_count: 2'),old_md_hash:hashText(readText(entry.mdPath))})
    assert.equal(readReviews(f.paths)[0].record.occurrence_count,2)
  })
  assert.equal(parseGovernanceMarkdown(readText(a.record_markdown)).occurrence_count,'2')
})

test('filesystem watcher processes a user save once and ignores its own resolved writes',async()=>{
  const f=fixture(),h=harness(f),a=await add(f,h)
  const stop=startGovernanceWatcher(h.ctx,f.config,f.paths,governance,h.workspace)
  try{
    decide(a,'keep_current','保存文件即可完成这次人工决定。')
    for(let i=0;i<80&&record(a).status!=='resolved';i++)await sleep(50)
    assert.equal(record(a).status,'resolved');const resolved=readText(a.record_json)
    writeFileSync(a.record_markdown,readText(a.record_markdown));await sleep(700)
    assert.equal(readText(a.record_json),resolved);assert.equal(h.calls.length,0)
  }finally{stop()}
})
