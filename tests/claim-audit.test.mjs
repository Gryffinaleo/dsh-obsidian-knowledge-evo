import test from 'node:test'
import assert from 'node:assert/strict'
import { knowledgeClaimUnits,checkClaimAudit } from '../dist/claim-audit.js'
import { parseValidation } from '../dist/validator.js'

const source='00Projects/示例/日志/今天.md'
const text='需求变更需要提交申请，由评审委员会审批。评审委员会审批之前，增加项目负责人的审批。'
const content=`---\ntype: knowledge\n---\n# 需求变更审批\n\n## 当前流程\n\n1. 提交需求变更申请。\n2. 项目负责人先审批，再由评审委员会审批。\n3. 审批通过后必须更新需求基线。\n\n## 来源与证据\n\n- [[${source}]]\n`
const units=knowledgeClaimUnits(content),sources=[{source_log:source,text}]
const pass=checks=>JSON.stringify({verdict:'pass',reason:'逐条原文核对完成且来源支持全部正文',risk_flags:[],semantic_alignment:{verdict:'agree',reason:'候选与目标知识属于同一审批主题'},internal_consistency:{verdict:'agree',reason:'整页各步骤顺序和章节结论互相一致'},claim_checks:checks})
const check=(id,quote)=>({claim_id:id,status:'supported',reason:'原文明确支持该项流程断言',evidence:[{source_log:source,quote}]})

test('claim audit covers every substantive line but excludes headings and source links',()=>{
  assert.equal(units.length,3)
  assert.match(units[2].text,/需求基线/)
  assert.ok(units.every(item=>!item.text.includes('00Projects/')))
})

test('source descriptions and claim-bearing headings also require evidence',()=>{
  const described=content.replace('## 来源与证据','## 审批通过才生效\n\n## 来源与证据').replace(`- [[${source}]]`,`- [[${source}]]：审批后必须更新需求基线。`)
  const extracted=knowledgeClaimUnits(described)
  assert.ok(extracted.some(item=>item.text==='审批通过才生效'))
  assert.ok(extracted.some(item=>item.text==='审批后必须更新需求基线。'))
})

test('pass cannot omit a claim or cite a quote absent from source',()=>{
  assert.equal(parseValidation(pass([check(1,'需求变更需要提交申请')]),{units,sources}).ok,false)
  assert.equal(parseValidation(pass([check(1,'需求变更需要提交申请'),check(2,'项目负责人'),check(3,'必须更新需求基线')]),{units,sources}).ok,false)
  assert.equal(checkClaimAudit([check(1,'需求变更需要提交申请'),check(1,'项目负责人'),check(3,'评审委员会审批')],units,sources).ok,false)
})

test('pass accepts complete audited claims with real quotes; unsupported claim must go to review',()=>{
  const checks=[check(1,'需求变更需要提交申请'),check(2,'评审委员会审批之前，增加项目负责人的审批'),check(3,'评审委员会审批')]
  assert.equal(parseValidation(pass(checks),{units,sources}).ok,true)
  checks[2]={...checks[2],status:'unsupported'}
  assert.equal(parseValidation(pass(checks),{units,sources}).ok,false)
})

test('pass requires explicit independent agreement on create or rewrite semantics',()=>{
  const payload=JSON.parse(pass([check(1,'需求变更需要提交申请'),check(2,'项目负责人'),check(3,'评审委员会审批')]))
  payload.semantic_alignment={verdict:'uncertain',reason:'尚不能确定目标页是否合适'}
  assert.equal(parseValidation(JSON.stringify(payload),{units,sources}).ok,false)
})

test('pass requires an explicit whole-page consistency judgement',()=>{
  const payload=JSON.parse(pass([check(1,'需求变更需要提交申请'),check(2,'项目负责人'),check(3,'评审委员会审批')]))
  delete payload.internal_consistency
  assert.match(parseValidation(JSON.stringify(payload),{units,sources}).reason,/整页断言/)
  payload.internal_consistency={verdict:'conflict',reason:'编号列表把前置审批写在委员会审批之后'}
  assert.equal(parseValidation(JSON.stringify(payload),{units,sources}).ok,false)
})

test('test placeholders cannot trigger manual approval; a grounded disagreement can',()=>{
  const placeholder={verdict:'manual_review',reason:'测试解析连通性，稍后提交完整校验结果。',risk_flags:['测试占位']}
  assert.equal(parseValidation(JSON.stringify(placeholder),{units,sources}).ok,false)
  const review={verdict:'manual_review',reason:'拟议顺序与原文明确的项目负责人审批先行条件冲突',risk_flags:['审批步骤顺序相反'],
    semantic_alignment:{verdict:'agree',reason:'候选和原页讨论同一需求变更审批流程'},
    internal_consistency:{verdict:'disagree',reason:'页面编号把前置审批放在委员会审批之后'},
    claim_checks:[check(1,'需求变更需要提交申请'),check(2,'评审委员会审批之前，增加项目负责人的审批'),
      {...check(3,'评审委员会审批之前，增加项目负责人的审批'),status:'unsupported',reason:'这段原文支持项目负责人先行，不支持拟议顺序'}]}
  assert.equal(parseValidation(JSON.stringify(review),{units,sources}).ok,true)
  review.claim_checks[2].evidence[0].quote='原始日志没有的内容'
  assert.equal(parseValidation(JSON.stringify(review),{units,sources}).ok,false)
})
