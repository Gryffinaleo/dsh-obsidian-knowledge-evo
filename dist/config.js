import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const DEFAULTS = Object.freeze({
  provider: 'deepseek-official',
  model: 'deepseek-v4-flash',
  timezone: 'Asia/Shanghai',
  debounceMs: 1500,
  stableReadIntervalMs: 350,
  stableReadAttempts: 12,
  sourceRemovalGraceMs: 60000,
  modelStageTimeoutMs: 180000,
  ingestRetryBaseMs: 300000,
  ingestRetryMaxMs: 21600000,
  ingestMaxFailures: 8, // Legacy compatibility only; transient failures never block by count.
  maxCandidates: 8,
  minCandidateConfidence: 0.55,
  retrievalTopK: 5,
  retrievalMinScore: 0.06,
  smallCorpusBroadLimit: 25,
  maxKnowledgeCharsPerPage: 8000,
  minRelationConfidence: 0.8,
  minCreateConfidence: 0.9,
  healthCheckEnabled: true,
  healthCheckNotBeforeDay: 3,
  healthCheckIntervalMs: 3600000,
  healthSemanticBatchSize: 8,
  healthMaxCharsPerPage: 4500,
  healthNearDuplicateThreshold: 0.58,
  finalSweepEnabled: true,
  finalSweepBatchLogs: 10,
  finalSweepMaxCharsPerLog: 5000,
  finalSweepMaxCandidatesPerBatch: 8,
})

function num(value, fallback, min, max) {
  const n = Number(value)
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback
}
function integer(value, fallback, min = 1) {
  const n = Number(value)
  return Number.isInteger(n) && n >= min ? n : fallback
}
function duration(value,fallback){
  const n=Number(value)
  return Number.isInteger(n)&&n>0&&n<=2147483647?n:fallback
}
function validateLocalConfig(local){
  const textKeys=['provider','model','timezone']
  const booleanKeys=['healthCheckEnabled','finalSweepEnabled']
  const unitKeys=['minCandidateConfidence','retrievalMinScore','minRelationConfidence','minCreateConfidence','healthNearDuplicateThreshold']
  const positiveIntegerKeys=['debounceMs','stableReadIntervalMs','stableReadAttempts','modelStageTimeoutMs','ingestRetryBaseMs','ingestRetryMaxMs','ingestMaxFailures','maxCandidates','retrievalTopK','maxKnowledgeCharsPerPage','healthCheckIntervalMs','healthSemanticBatchSize','healthMaxCharsPerPage','finalSweepBatchLogs','finalSweepMaxCharsPerLog','finalSweepMaxCandidatesPerBatch']
  for(const key of textKeys)if(Object.hasOwn(local,key)&&(typeof local[key]!=='string'||!local[key].trim()))throw new Error(key+' 必须是非空字符串')
  for(const key of booleanKeys)if(Object.hasOwn(local,key)&&typeof local[key]!=='boolean')throw new Error(key+' 必须是布尔值')
  for(const key of unitKeys)if(Object.hasOwn(local,key)&&(typeof local[key]!=='number'||!Number.isFinite(local[key])||local[key]<0||local[key]>1))throw new Error(key+' 必须是 0～1 的数字')
  for(const key of positiveIntegerKeys)if(Object.hasOwn(local,key)&&(!Number.isInteger(local[key])||local[key]<1||local[key]>2147483647))throw new Error(key+' 必须是正整数')
  if(Object.hasOwn(local,'smallCorpusBroadLimit')&&(!Number.isInteger(local.smallCorpusBroadLimit)||local.smallCorpusBroadLimit<0))throw new Error('smallCorpusBroadLimit 必须是非负整数')
  if(Object.hasOwn(local,'sourceRemovalGraceMs')&&(!Number.isInteger(local.sourceRemovalGraceMs)||local.sourceRemovalGraceMs<0||local.sourceRemovalGraceMs>2147483647))throw new Error('sourceRemovalGraceMs 必须是非负整数')
  if(Object.hasOwn(local,'healthCheckNotBeforeDay')&&(!Number.isInteger(local.healthCheckNotBeforeDay)||local.healthCheckNotBeforeDay<1||local.healthCheckNotBeforeDay>28))throw new Error('healthCheckNotBeforeDay 必须是 1～28 的整数')
  if(Object.hasOwn(local,'maxKnowledgeCharsPerPage')&&local.maxKnowledgeCharsPerPage<1000)throw new Error('maxKnowledgeCharsPerPage 至少为 1000')
  if(Object.hasOwn(local,'healthMaxCharsPerPage')&&local.healthMaxCharsPerPage<1000)throw new Error('healthMaxCharsPerPage 至少为 1000')
  if(Object.hasOwn(local,'finalSweepMaxCharsPerLog')&&local.finalSweepMaxCharsPerLog<500)throw new Error('finalSweepMaxCharsPerLog 至少为 500')
  if(Object.hasOwn(local,'timezone'))new Intl.DateTimeFormat('en-US',{timeZone:local.timezone})
}

export function isKnowledgeWorkspace(path) {
  return existsSync(join(path, '00Projects'))
    && existsSync(join(path, '01Knowledge'))
    && existsSync(join(path, '.dsh', 'skills', 'dsh-obsidian-knowledge-evo', 'SKILL.md'))
}

export function discoverVault(ctx, options = {}) {
  // 优先级：插件配置里的 vaultPath > 环境变量 > 已注册工作区里唯一的那个知识库。
  const configured = typeof options.vaultPath === 'string' ? options.vaultPath.trim() : ''
  const explicit = configured || process.env.DSH_KNOWLEDGE_VAULT?.trim()
  if (explicit) {
    const absolute = resolve(explicit)
    if (!isKnowledgeWorkspace(absolute)) throw new Error(`知识库路径无效（缺 00Projects、01Knowledge 或 .dsh/skills/dsh-obsidian-knowledge-evo/SKILL.md）: ${absolute}`)
    return absolute
  }

  const candidates = (ctx.workspaceRegistry?.list?.() ?? [])
    .map(item => item?.path)
    .filter(path => typeof path === 'string' && isKnowledgeWorkspace(path))

  if (candidates.length === 1) return candidates[0]
  if (candidates.length === 0) {
    throw new Error('未发现工作知识库。请先在 DeepSeek Harness Desktop 左侧“工作区”中添加包含 00Projects、01Knowledge 和 .dsh/skills/dsh-obsidian-knowledge-evo 的目录。')
  }
  throw new Error(`发现多个知识库工作区，无法自动选择：${candidates.join(' | ')}。可在插件配置里填 vaultPath，或设置 DSH_KNOWLEDGE_VAULT 指定。`)
}

/** 在已注册的工作区里找这个知识库；没注册返回 null。 */
export function findWorkspace(ctx, vaultPath) {
  return (ctx.workspaceRegistry?.list?.() ?? []).find(item => item?.path === vaultPath) ?? null
}

/**
 * 知识库必需是一个已注册的 DSH 工作区，否则内部模型会话无处可挂（`workspace.attachSession`）。
 * 首次使用时自动补注册一次，省得用户被"插件不加载"卡住；失败只警告，不阻断文献子系统。
 */
export async function ensureWorkspace(ctx, vaultPath) {
  const existing = findWorkspace(ctx, vaultPath)
  if (existing) return existing
  const registry = ctx.workspaceRegistry
  if (!registry || typeof registry.create !== 'function') return null
  try {
    await registry.create(vaultPath, 'Obsidian 知识库')
    const created = findWorkspace(ctx, vaultPath)
    if (created) console.log(`[obsidian-knowledge-evo] 已把知识库注册为工作区: ${vaultPath}`)
    return created
  } catch (error) {
    console.warn(`[obsidian-knowledge-evo] 自动注册工作区失败（可在左侧“工作区”手动添加）: ${vaultPath} —— ${String(error?.message || error)}`)
    return null
  }
}

export function loadConfig(vaultPath) {
  const path = join(vaultPath, '.dsh', 'knowledge-evolution.config.json')
  let local = {}
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('配置文件顶层必须是对象')
      validateLocalConfig(parsed)
      local = parsed
    } catch (error) {
      throw new Error('知识进化配置文件无效，已停止自动写入: '+path,{cause:error})
    }
  }
  return Object.freeze({
    vaultPath,
    provider: typeof local.provider === 'string' && local.provider.trim() ? local.provider.trim() : DEFAULTS.provider,
    model: typeof local.model === 'string' && local.model.trim() ? local.model.trim() : DEFAULTS.model,
    timezone: typeof local.timezone === 'string' && local.timezone.trim() ? local.timezone.trim() : DEFAULTS.timezone,
    debounceMs: integer(local.debounceMs, DEFAULTS.debounceMs),
    stableReadIntervalMs: integer(local.stableReadIntervalMs, DEFAULTS.stableReadIntervalMs),
    stableReadAttempts: integer(local.stableReadAttempts, DEFAULTS.stableReadAttempts),
    sourceRemovalGraceMs: integer(local.sourceRemovalGraceMs, DEFAULTS.sourceRemovalGraceMs, 0),
    modelStageTimeoutMs: duration(local.modelStageTimeoutMs, DEFAULTS.modelStageTimeoutMs),
    ingestRetryBaseMs: duration(local.ingestRetryBaseMs, DEFAULTS.ingestRetryBaseMs),
    ingestRetryMaxMs: duration(local.ingestRetryMaxMs, DEFAULTS.ingestRetryMaxMs),
    ingestMaxFailures: integer(local.ingestMaxFailures, DEFAULTS.ingestMaxFailures),
    maxCandidates: integer(local.maxCandidates, DEFAULTS.maxCandidates),
    minCandidateConfidence: num(local.minCandidateConfidence, DEFAULTS.minCandidateConfidence, 0, 1),
    retrievalTopK: integer(local.retrievalTopK, DEFAULTS.retrievalTopK),
    retrievalMinScore: num(local.retrievalMinScore, DEFAULTS.retrievalMinScore, 0, 1),
    smallCorpusBroadLimit: integer(local.smallCorpusBroadLimit, DEFAULTS.smallCorpusBroadLimit, 0),
    maxKnowledgeCharsPerPage: integer(local.maxKnowledgeCharsPerPage, DEFAULTS.maxKnowledgeCharsPerPage, 1000),
    minRelationConfidence: num(local.minRelationConfidence, DEFAULTS.minRelationConfidence, 0, 1),
    minCreateConfidence: num(local.minCreateConfidence, DEFAULTS.minCreateConfidence, 0, 1),
    healthCheckEnabled: typeof local.healthCheckEnabled === 'boolean' ? local.healthCheckEnabled : DEFAULTS.healthCheckEnabled,
    healthCheckNotBeforeDay: integer(local.healthCheckNotBeforeDay, DEFAULTS.healthCheckNotBeforeDay),
    healthCheckIntervalMs: integer(local.healthCheckIntervalMs, DEFAULTS.healthCheckIntervalMs),
    healthSemanticBatchSize: integer(local.healthSemanticBatchSize, DEFAULTS.healthSemanticBatchSize),
    healthMaxCharsPerPage: integer(local.healthMaxCharsPerPage, DEFAULTS.healthMaxCharsPerPage, 1000),
    healthNearDuplicateThreshold: num(local.healthNearDuplicateThreshold, DEFAULTS.healthNearDuplicateThreshold, 0, 1),
    finalSweepEnabled: typeof local.finalSweepEnabled === 'boolean' ? local.finalSweepEnabled : DEFAULTS.finalSweepEnabled,
    finalSweepBatchLogs: integer(local.finalSweepBatchLogs, DEFAULTS.finalSweepBatchLogs),
    finalSweepMaxCharsPerLog: integer(local.finalSweepMaxCharsPerLog, DEFAULTS.finalSweepMaxCharsPerLog, 500),
    finalSweepMaxCandidatesPerBatch: integer(local.finalSweepMaxCandidatesPerBatch, DEFAULTS.finalSweepMaxCandidatesPerBatch),
  })
}
