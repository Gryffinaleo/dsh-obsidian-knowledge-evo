import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS } from '../dist/config.js'
import { hasSourceLink, pathsFor, ensureRuntimeDirectories, validateKnowledgeDocument, resolveLogContext, readStableSourceSnapshot } from '../dist/utils.js'
import { validateSourceReferences } from '../dist/source-reference.js'
import { referencedPages } from '../dist/source-reconciliation.js'
import { parsePlan } from '../dist/knowledge-plan.js'
import { parseValidation } from '../dist/validator.js'
import { executeEligibleAction } from '../dist/knowledge-update.js'

const source='00Projects/示例 项目/日志/2026-10-07.md'
const doc=ref=>`---\ntype: knowledge\n---\n# 需求变更\n\n本项目需求变更需要提交申请，由项目负责人审批，再由评审委员会审批。\n\n## 来源与证据\n- ${ref}：记录本项目申请及两级审批要求。\n`

test('new knowledge requires a real source link; a bare path or code example is insufficient',()=>{
  for(const ref of [source,'`[['+source+']]`','```md\n[['+source+']]\n```','\\[['+source+']]','日志]('+source+')']){
    assert.equal(validateKnowledgeDocument(doc(ref),source).ok,false)
  }
  for(const ref of [`[[${source}]]`,`[[${source.replace(/\.md$/u,'')}#审批|项目日志]]`,`[项目日志](<${encodeURI(source)}>)`]){
    assert.equal(hasSourceLink(doc(ref),source),true)
    assert.equal(validateKnowledgeDocument(doc(ref),source).ok,true)
  }
  assert.equal(hasSourceLink(doc(`[[${source}.bak]]`),source),false)
})

test('Plan rejects the observed bare source path and accepts its wiki link correction',()=>{
  const relation={relation:'new_knowledge',planned_action:'CREATE_KNOWLEDGE'}
  const plan={action:'CREATE_KNOWLEDGE',target:'01Knowledge/需求变更.md',change_summary:'根据本项目日志生成简明审批要求',current_content_hash:'',proposed_content:doc(source)}
  assert.equal(parsePlan(JSON.stringify(plan),relation,[],[source]).ok,false)
  plan.proposed_content=doc(`[[${source}|项目日志]]`)
  assert.equal(parsePlan(JSON.stringify(plan),relation,[],[source]).ok,true)
})

test('legacy plain source paths remain discoverable for source retraction',()=>{
  const page={relative:'01Knowledge/旧知识.md',text:doc(source)}
  assert.deepEqual(referencedPages({pages:[page]},source),[page])
})

test('source validation rejects bare citations even when no candidate source is required',()=>{
  const vaultPath=mkdtempSync(join(tmpdir(),'knowledge-link-test-'))
  const config={...DEFAULTS,vaultPath},paths=pathsFor(config)
  ensureRuntimeDirectories(paths)
  const file=join(vaultPath,...source.split('/'))
  mkdirSync(join(file,'..'),{recursive:true})
  writeFileSync(file,'需求变更需要申请及两级审批。')
  const args={config,paths,action:'REWRITE_KNOWLEDGE',currentContent:doc(source),candidate:{evidence:[]}}
  assert.equal(validateSourceReferences({...args,content:doc(source)}).ok,false)
  assert.equal(validateSourceReferences({...args,content:doc(`[[${source}]]`)}).ok,true)
})

test('unresolved risk flags cannot accompany pass even with a complete model response',()=>{
  const payload={verdict:'pass',reason:'原始资料存在适用范围泛化风险但准备放行',risk_flags:['页面将单项目做法泛化为通用规则'],
    semantic_alignment:{verdict:'agree',reason:'本次修改应当更新同一主题页面'},internal_consistency:{verdict:'agree',reason:'模型声明全文各章节相互一致'},claim_checks:[]}
  assert.match(parseValidation(JSON.stringify(payload)).reason,/risk_flags/)
  payload.verdict='manual_review'
  assert.equal(parseValidation(JSON.stringify(payload)).ok,false)
  payload.semantic_alignment={verdict:'uncertain',reason:'仅有单项目来源但计划要泛化为所有项目'}
  assert.equal(parseValidation(JSON.stringify(payload)).ok,true)
})

test('execution also refuses a pass with unresolved risks without touching knowledge',async()=>{
  const vaultPath=mkdtempSync(join(tmpdir(),'knowledge-risk-test-'))
  const config={...DEFAULTS,vaultPath,stableReadIntervalMs:1},paths=pathsFor(config)
  ensureRuntimeDirectories(paths)
  mkdirSync(paths.KNOWLEDGE,{recursive:true})
  const log=join(vaultPath,...source.split('/'))
  mkdirSync(join(log,'..'),{recursive:true})
  writeFileSync(log,'需求变更需要提交申请，由项目负责人审批，再由评审委员会审批。')
  writeFileSync(join(paths.PROJECTS,'示例 项目','项目概况.md'),'这是单个项目。')
  const snapshot=await readStableSourceSnapshot(config,resolveLogContext(config,paths,log))
  let reviewed=false
  const result=await executeEligibleAction({config,paths,snapshot,candidate:{},relation:{relation:'new_knowledge'},
    plan:{action:'CREATE_KNOWLEDGE',target:'01Knowledge/需求变更.md',proposed_content:doc(`[[${source}]]`)},
    validation:{verdict:'pass',risk_flags:['适用范围没有来源支持']},
    onManualReview:async()=>{reviewed=true;return {status:'manual_review'}}})
  assert.equal(reviewed,true)
  assert.equal(result.status,'manual_review')
  assert.equal(existsSync(join(paths.KNOWLEDGE,'需求变更.md')),false)
})
