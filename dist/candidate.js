import { makeStringTool, makeUserMessage, verifySourceSnapshot } from './utils.js'
import { createModelStage, waitForModelStage, finishModelStage } from './model-stage.js'

function clean(value) { return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '' }
function normalized(value) { return value.replace(/\s+/g, '').trim() }

export function parseCandidateSubmission(payloadJson, logText, config) {
  if (typeof payloadJson !== 'string') return { ok: false, reason: 'payload_json 必须是 JSON 字符串' }
  let parsed
  try { parsed = JSON.parse(payloadJson) } catch { return { ok: false, reason: 'payload_json 不是合法 JSON' } }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.candidates)) return { ok: false, reason: '必须提供 candidates 数组' }
  if (parsed.candidates.length > config.maxCandidates) return { ok: false, reason: `候选数量超过上限 ${config.maxCandidates}` }
  const candidates = []
  const seen = new Set()
  for (let i = 0; i < parsed.candidates.length; i++) {
    const raw = parsed.candidates[i]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: `candidate[${i}] 必须是对象` }
    if (typeof raw.statement !== 'string') return { ok: false, reason: `candidate[${i}].statement 必须是字符串，不得使用数组或对象` }
    if (typeof raw.reason !== 'string') return { ok: false, reason: `candidate[${i}].reason 必须是字符串，不得使用数组或对象` }
    if (typeof raw.topic !== 'string') return { ok: false, reason: `candidate[${i}].topic 必须是字符串，不得使用数组或对象` }
    if (typeof raw.evidence_excerpt !== 'string') return { ok: false, reason: `candidate[${i}].evidence_excerpt 必须是字符串，不得使用数组或对象` }
    if (typeof raw.confidence !== 'number') return { ok: false, reason: `candidate[${i}].confidence 必须是 number，不得使用数字字符串` }
    const statement = clean(raw?.statement)
    const reason = clean(raw?.reason)
    const topic = clean(raw?.topic)
    const evidence = clean(raw?.evidence_excerpt)
    const confidence = Number(raw?.confidence)
    if (statement.length < 12 || statement.length > 1200) return { ok: false, reason: `candidate[${i}].statement 长度不合法` }
    if (reason.length < 6 || reason.length > 600) return { ok: false, reason: `candidate[${i}].reason 长度不合法` }
    if (topic.length < 1 || topic.length > 120) return { ok: false, reason: `candidate[${i}].topic 长度不合法` }
    if (!Number.isFinite(confidence) || confidence < config.minCandidateConfidence || confidence > 1) return { ok: false, reason: `candidate[${i}].confidence 不合法` }
    if (evidence.length < 4 || !normalized(logText).includes(normalized(evidence))) return { ok: false, reason: `candidate[${i}].evidence_excerpt 必须逐字来自当前日志` }
    const key = `${topic}\n${statement}`.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    candidates.push({ statement, reason, topic, confidence, evidence_excerpt: evidence, evidence: [{ source_log: null, excerpt: evidence }] })
  }
  return { ok: true, value: candidates }
}

function candidateContract(config) {
  return [
    'payload_json 必须是 JSON 字符串；解析后的完整结构为：',
    '{"candidates":[{"statement":"至少12字符、至多1200字符的单个字符串","reason":"至少6字符、至多600字符的单个字符串","topic":"至少1字符、至多120字符的单个字符串","confidence":0.8,"evidence_excerpt":"至少4字符且逐字来自当前日志的单个字符串"}]}',
    `candidates 必须是数组，最多 ${config.maxCandidates} 项；没有候选时提交 {"candidates":[]}。`,
    `confidence 必须是 number（不能是字符串），范围为 ${config.minCandidateConfidence} 到 1。`,
    'statement、reason、topic、evidence_excerpt 都必须是 string，禁止使用数组、对象、null 或其他类型。',
  ].join('\n')
}

function prompt(governance, snapshot, config) {
  return [
    '这是知识自动进化系统的“候选知识抽取”阶段。',
    '只提取值得长期复用的候选，不检索知识库，不修改任何文件。',
    '普通进度、临时沟通和一次性事实可以返回空数组。',
    '从完整语义判断日志中的观察是在补充同一可复用结论的条件、步骤、例外、结果或后续安排，还是提出独立经验。能形成一条边界清楚的知识时合为一条候选；合写会混淆不同问题或适用范围时分别提取。段落、标题、关键词、主体或同一来源不能单独决定。',
    '提交多个候选前逐对核对：若一条只是另一条同一流程的单个环节、条件或重复表述，应合为一条；不要把同一来源的一条流程同时拆成总流程和其中一个审批环节。',
    '逐句核对前后关系：前句概述某环节，后句补充其前置条件或审批，不构成顺序冲突；原文明确写“之前”“之后”时不得声称先后顺序不明。只有原文给出相互排斥的实际要求，才能提出冲突或待确认。',
    '区分已经发生的整改与未来计划，不能把“后续将继续采用”写成已经多次验证。',
    '候选只陈述日志明示或由原文直接支持的内容；不得把常见做法、预期效果、审批结果或未记载的禁止性规则补成项目事实。',
    'evidence_excerpt 必须逐字来自当前日志。',
    '唯一正式输出方式是调用 knowledge_candidate_submit。',
    candidateContract(config),
    '',
    '【治理规则】', governance,
    '',
    `【项目】${snapshot.context.projectName}`,
    '【项目概况】', snapshot.projectOverviewText,
    `【当前日志】${snapshot.context.logRelative}`,
    snapshot.logText,
  ].join('\n')
}

export async function extractCandidates(ctx, config, governance, snapshot, workspace) {
  const sessionId = `ke-candidate-${Date.now()}-${Math.random().toString(36).slice(2,7)}`
  const agent = await createModelStage(ctx,config,workspace,sessionId)
  let submitted = null
  let attempts = 0
  let disposeRestriction
  let disposeTool
  try{
  if(typeof agent?.ctx?.tools?.restrict!=='function'){
    throw new Error('Harness 缺少工具隔离能力，禁止启动生成式任务')
  }
  disposeRestriction=agent.ctx.tools.restrict({allow:[]})
  disposeTool= agent.ctx.tools.register(makeStringTool({
    name: 'knowledge_candidate_submit',
    description: `这是候选知识的唯一正式提交方式。\n${candidateContract(config)}`,
    execute(args) {
      attempts += 1
      if (attempts > 3) return 'REJECTED: 提交次数超过上限'
      const parsed = parseCandidateSubmission(args?.payload_json, snapshot.logText, config)
      if (!parsed.ok) return `REJECTED: ${parsed.reason}`
      submitted = parsed.value
      return `ACCEPTED: candidates=${submitted.length}`
    },
  }))
    agent.followup(makeUserMessage(prompt(governance, snapshot, config), 'knowledge-evolution-plugin'))
    await waitForModelStage(agent,config,sessionId)
    const source = verifySourceSnapshot(snapshot)
    if (!source.ok) throw new Error(`原始资料在候选抽取期间发生变化: ${source.reason}`)
    if (!submitted) throw new Error('候选抽取 Agent 未提交合法结果')
    return { session_id: sessionId, candidates: submitted.map(item => ({ ...item, evidence: [{ source_log: snapshot.context.logRelative, excerpt: item.evidence_excerpt }] })) }
  } finally {
    await finishModelStage(ctx,config,sessionId,agent,disposeTool,disposeRestriction)
  }
}
