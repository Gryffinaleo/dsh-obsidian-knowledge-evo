import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,mkdirSync,writeFileSync,existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS } from '../dist/config.js'
import { pathsFor,ensureRuntimeDirectories,resolveLogContext,readStableSourceSnapshot,readText } from '../dist/utils.js'
import { scanKnowledgeCorpus,retrieveWithMetadata } from '../dist/retrieval.js'
import { analyzeRelation,parseRelation } from '../dist/semantic-analysis.js'
import { evolveCandidate } from '../dist/evolution.js'
import { withMockClaimAudit } from './mock-claim-audit.mjs'

const governance={relation:'依照通用关系分类规则判断。',plan:'生成有来源的完整页面。',validation:'独立检查来源与拟议变更。'}
async function fixture(overrides={}){
  const config={...DEFAULTS,vaultPath:mkdtempSync(join(tmpdir(),'ke-relation-confidence-')),stableReadIntervalMs:1,...overrides}
  const paths=pathsFor(config);ensureRuntimeDirectories(paths);mkdirSync(paths.KNOWLEDGE,{recursive:true})
  const source='00Projects/普通项目/日志/随手记录.md',log=join(config.vaultPath,source)
  mkdirSync(join(log,'..'),{recursive:true})
  writeFileSync(log,'Repeated work was consistent when the starting conditions were checked first.')
  writeFileSync(join(log,'../../项目概况.md'),'An ordinary project with freely written observations.')
  const snapshot=await readStableSourceSnapshot(config,resolveLogContext(config,paths,log))
  const candidate={topic:'重复操作的前提',statement:'重复操作前确认前提条件，有助于保持结论一致。',confidence:0.95,evidence:[{source_log:source,excerpt:readText(log)}]}
  return {config,paths,snapshot,candidate,source}
}
function page(source,body='重复操作应明确适用条件，并通过原始日志追溯具体观察。'){
  return '---\ntype: knowledge\n---\n# 可复用经验\n\n'+body.repeat(4)+'\n\n## 来源与证据\n- [['+source+']]\n'
}
function harness(respond){
  const calls=[]
  return {calls,workspace:{async attachSession(){}},ctx:{workspaceRegistry:{async archiveSession(){}},agentLoop:{async create(){
    let tool,prompt
    return {ctx:{tools:{restrict(){return ()=>{}},register(value){tool=value;return ()=>{}}}},cancel(){},
      followup(message){prompt=message.content[0].text;calls.push({name:tool.name,prompt,description:tool.description})},
      async whenIdle(){assert.match(await tool.execute({payload_json:JSON.stringify(withMockClaimAudit(tool.name,respond(tool.name,prompt),prompt))}),/^ACCEPTED/)}
    }
  }}}}
}
function coverage(prompt){return JSON.parse(prompt.split('【检索范围元数据（程序提供的事实，不是模型推测）】\n')[1].split('\n')[0])}
const newRelation=(confidence=0.96,reason='候选具有长期复用价值，全量检索确认没有现有页面能够承载。')=>({relation:'new_knowledge',confidence,reason,primary_target:null,target_excerpt:''})
function retrieve(f){return retrieveWithMetadata(f.config,f.candidate,scanKnowledgeCorpus(f.config,f.paths))}

test('classification calibration does not inflate confidence or relax the CREATE threshold',()=>{
  assert.equal(DEFAULTS.minRelationConfidence,0.8);assert.equal(DEFAULTS.minCreateConfidence,0.9)
  for(const confidence of [0.72,0.82,0.89,0.9,0.96]){
    const parsed=parseRelation(JSON.stringify(newRelation(confidence)),[],DEFAULTS)
    assert.equal(parsed.ok,true);assert.equal(parsed.value.confidence,confidence)
    assert.equal(parsed.value.planned_action,confidence>=0.9?'CREATE_KNOWLEDGE':'MANUAL_REVIEW')
  }
})

for(const verdict of ['pass','reject'])test('empty corpus and single-project reusable candidate retain high relation confidence; Validation '+verdict+' controls writing',async()=>{
  const f=await fixture({smallCorpusBroadLimit:0}),target='01Knowledge/操作经验.md'
  writeFileSync(join(f.paths.KNOWLEDGE,'知识模板.md'),page(f.source))
  const h=harness(name=>{
    if(name==='knowledge_relation_submit')return newRelation()
    if(name==='knowledge_plan_submit')return {action:'CREATE_KNOWLEDGE',target,current_content_hash:'',change_summary:'依据原始观察形成可复用的完整知识表述',proposed_content:page(f.source)}
    if(name==='knowledge_validation_submit')return {verdict,reason:verdict==='pass'?'原始证据支持有边界的知识表述且来源真实':'虽然新知识关系明确，但证据暂不足以支持该拟议表述',risk_flags:[]}
    throw new Error(name)
  })
  const result=await evolveCandidate(h.ctx,f.config,f.paths,governance,h.workspace,f.snapshot,f.candidate)
  const relationCall=h.calls[0],meta=coverage(relationCall.prompt)
  assert.equal(meta.total_knowledge_pages,0);assert.equal(meta.scanned_or_retrieved_pages,0)
  assert.equal(meta.retrieval_mode,'full_corpus');assert.equal(meta.corpus_complete,true)
  assert.equal(result.relation.confidence,0.96);assert.equal(result.relation.planned_action,'CREATE_KNOWLEDGE')
  assert.deepEqual(result.relation.retrieval_metadata,meta)
  assert.deepEqual(h.calls.map(c=>c.name),verdict==='pass'?
    ['knowledge_relation_submit','knowledge_plan_submit','knowledge_validation_submit']:
    ['knowledge_relation_submit','knowledge_plan_submit','knowledge_validation_submit','knowledge_plan_submit','knowledge_validation_submit'])
  if(verdict==='reject')assert.match(h.calls[3].prompt,/上一版方案未通过独立校验/)
  assert.equal(existsSync(join(f.config.vaultPath,target)),verdict==='pass')
  assert.equal(result.execution.status,verdict==='pass'?'committed':'manual_review')
  for(const text of [relationCall.prompt,relationCall.description]){
    assert.match(text,/当前候选与现有知识之间属于所选 relation 的确定程度/)
    assert.match(text,/禁止仅因为来源只有一个项目/)
    assert.match(text,/candidate evidence authority/)
    assert.match(text,/Validator 是否可能通过/)
    assert.match(text,/不得为了超过自动处理阈值而人为提高 confidence/)
  }
})

test('a corrected draft gets a fresh independent pass and commits without human review',async()=>{
  const f=await fixture({smallCorpusBroadLimit:0}),target='01Knowledge/操作经验.md'
  writeFileSync(join(f.paths.KNOWLEDGE,'知识模板.md'),page(f.source))
  let validations=0
  const h=harness(name=>{
    if(name==='knowledge_relation_submit')return newRelation()
    if(name==='knowledge_plan_submit')return {action:'CREATE_KNOWLEDGE',target,current_content_hash:'',change_summary:'依据原始观察形成可复用的完整知识表述',proposed_content:page(f.source)}
    if(name==='knowledge_validation_submit')return ++validations===1?
      {verdict:'manual_review',reason:'首稿的一处额外解释没有得到原始日志的支持',risk_flags:['首稿存在无依据的解释']}:
      {verdict:'pass',reason:'修订后的知识表述与原始日志一致，来源逐条支持',risk_flags:[]}
    throw new Error(name)
  })
  const result=await evolveCandidate(h.ctx,f.config,f.paths,governance,h.workspace,f.snapshot,f.candidate)
  assert.equal(validations,2)
  assert.equal(result.validation.verdict,'pass')
  assert.equal(result.execution.status,'committed')
  assert.equal(existsSync(join(f.config.vaultPath,target)),true)
  assert.match(h.calls[3].prompt,/上一版方案未通过独立校验/)
})

test('relation confidence is decoupled from source count and observation count',async()=>{
  const f=await fixture(),{pages,metadata}=retrieve(f),h=harness(()=>newRelation(0.94))
  const second='00Projects/另一个项目/日志/观察.md',absolute=join(f.config.vaultPath,second)
  mkdirSync(join(absolute,'..'),{recursive:true});writeFileSync(absolute,'Another observation under the same stated conditions.')
  const variants=[f.candidate,{...f.candidate,occurrence_count:1000,evidence:[...f.candidate.evidence,...f.candidate.evidence]},
    {...f.candidate,evidence:[...f.candidate.evidence,{source_log:second,excerpt:readText(absolute)}]}]
  for(const candidate of variants){
    const result=await analyzeRelation(h.ctx,f.config,governance.relation,f.snapshot,candidate,pages,h.workspace,metadata)
    assert.equal(result.confidence,0.94);assert.equal(result.planned_action,'CREATE_KNOWLEDGE')
  }
  assert.ok(h.calls.every(call=>!call.prompt.includes('occurrence_count')))
})

test('genuine extension versus refinement ambiguity remains below threshold with full coverage',async()=>{
  const f=await fixture(),target='01Knowledge/当前经验.md';writeFileSync(join(f.config.vaultPath,target),page(f.source))
  const {pages,metadata}=retrieve(f)
  const h=harness(()=>({relation:'content_extension',confidence:0.72,reason:'候选可能补充缺失条件，也可能精炼现有宽泛表述，两种关系都合理。',primary_target:target,target_excerpt:'重复操作应明确适用条件'}))
  const result=await analyzeRelation(h.ctx,f.config,governance.relation,f.snapshot,f.candidate,pages,h.workspace,metadata)
  assert.equal(coverage(h.calls[0].prompt).corpus_complete,true)
  assert.equal(result.confidence,0.72);assert.equal(result.planned_action,'MANUAL_REVIEW')
})

test('large corpus top_k exposes incomplete recall and permits genuine uncertainty',async()=>{
  const f=await fixture({smallCorpusBroadLimit:2,retrievalTopK:1,retrievalMinScore:0})
  for(let i=0;i<4;i++)writeFileSync(join(f.paths.KNOWLEDGE,'页面'+i+'.md'),page(f.source))
  const {pages,metadata}=retrieve(f)
  const h=harness(()=>newRelation(0.72,'候选主题与已展示页面边界相近，其他页面尚未展示，不能排除存在可承载页面。'))
  const result=await analyzeRelation(h.ctx,f.config,governance.relation,f.snapshot,f.candidate,pages,h.workspace,metadata)
  assert.deepEqual([metadata.total_knowledge_pages,metadata.scanned_or_retrieved_pages,metadata.retrieval_mode,metadata.corpus_complete],[4,1,'top_k',false])
  assert.equal(coverage(h.calls[0].prompt).corpus_complete,false)
  assert.equal(result.confidence,0.72);assert.equal(result.planned_action,'MANUAL_REVIEW')
})

test('zero top_k hits are not reported as an empty corpus',async()=>{
  const f=await fixture({smallCorpusBroadLimit:0,retrievalMinScore:1})
  writeFileSync(join(f.paths.KNOWLEDGE,'不同主题.md'),page(f.source,'完全不同的讨论主题。'))
  const {pages,metadata}=retrieve(f),h=harness(()=>newRelation(0.7,'召回结果为空而现有知识尚未全部比较，需要保留关系不确定性。'))
  assert.equal(pages.length,0)
  await analyzeRelation(h.ctx,f.config,governance.relation,f.snapshot,f.candidate,pages,h.workspace,metadata)
  assert.equal(coverage(h.calls[0].prompt).total_knowledge_pages,1)
  assert.equal(coverage(h.calls[0].prompt).corpus_complete,false)
  assert.match(h.calls[0].prompt,/本次没有召回页面；不能仅凭空结果断言/)
})

test('small corpus cutoff includes every page while disclosing truncated text separately',async()=>{
  const f=await fixture({smallCorpusBroadLimit:2,maxKnowledgeCharsPerPage:40})
  for(let i=0;i<2;i++)writeFileSync(join(f.paths.KNOWLEDGE,'页面'+i+'.md'),page(f.source))
  const {metadata}=retrieve(f)
  assert.deepEqual([metadata.total_knowledge_pages,metadata.scanned_or_retrieved_pages,metadata.retrieval_mode,metadata.corpus_complete],[2,2,'full_corpus',true])
  assert.equal(metadata.page_content_complete,false);assert.equal(metadata.truncated_pages.length,2)
})

test('missing legacy retrieval metadata never implies a complete empty corpus',async()=>{
  const f=await fixture(),h=harness(()=>newRelation(0.7,'缺少检索范围元数据，关系分类需要保留不确定性。'))
  await analyzeRelation(h.ctx,f.config,governance.relation,f.snapshot,f.candidate,[],h.workspace)
  assert.equal(coverage(h.calls[0].prompt).total_knowledge_pages,null)
  assert.equal(coverage(h.calls[0].prompt).corpus_complete,false)
})
