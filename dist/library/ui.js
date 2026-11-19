/**
 * 插件界面的 host 半边：快照 / 动作 / 设置 / 模型 四个 POST 路由。
 *
 * 契约见 `docs/ui-contract.md`——字段名与信封格式以那份文档为准，client 半边按同一份实现。
 * 设计约束：
 *  - 通过 `connection` 服务注册路由，统一 `{ ok:true, value }` / `{ ok:false, error }` 信封；
 *  - 所有读取都容错：单个文件损坏/缺失只让对应字段退化成 0 / null / []，不让请求失败；
 *  - 动作类路由只负责"踢一脚"就返回，不阻塞请求；进度由客户端轮询 state 获得；
 *  - 趋势采样最多每 60 秒一行，超过 2000 行截断并用临时文件 + rename 原子重写。
 *
 * @module dsh-obsidian-knowledge-evo/library/ui
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { inspectVault } from './vault-check.js'
import { activeIndex, listIndexes, readDocs } from './index-store.js'
import { describeLock, isLockStale, readLock } from './lock.js'
import { countOcrCachePages, ocrSummary } from './ocr-stats.js'
import { listModels } from './pipeline.js'
import { readProgress } from './progress.js'
import { LIBRARY_DEFAULTS, clearSettingsOverride, readSettingsOverride, resolveLibrarySettings, writeSettingsOverride } from './settings.js'
import { quotaView, tokenExpiryView, tokenFingerprint } from './mineru-quota.js'
export { tokenExpiryView }
import { resolveOcrProvider } from './pipeline.js'
import { describeState, updateState } from './state.js'
import { MISSING_SERVICE_HINT, createZoteroReader } from './zotero.js'

// 覆盖文件的读写住在 settings.ts（解析设置时同一处消费），这里按契约再导出一次。
export { readSettingsOverride, writeSettingsOverride }
// OCR 页数口径统一住在 ocr-stats.ts；这里再导出，兼容旧调用方。
export { countOcrCachePages, ocrSummary }

/** 路由前缀：client 用相对路径 `api/obsidian-knowledge-evo/...` 调用。 */
export const ROUTE_PREFIX = '/api/obsidian-knowledge-evo'
export const ROUTE_STATE = ROUTE_PREFIX + '/state'
export const ROUTE_ACT = ROUTE_PREFIX + '/act'
export const ROUTE_SETTINGS = ROUTE_PREFIX + '/settings'
export const ROUTE_MODELS = ROUTE_PREFIX + '/models'
/** 知识库位置：检测候选目录是否是一个完整可用的库。 */
export const ROUTE_VAULT_CHECK = ROUTE_PREFIX + '/vault-check'
/** 知识库位置：先检测再保存（写进当前库的 settings-ui.json，重启插件后生效）。 */
export const ROUTE_VAULT_SET = ROUTE_PREFIX + '/vault-set'
/** 引用详情：按 lit_search 的 searchId 回查命中内容（聊天引用卡片/右侧栏用）。 */
export const ROUTE_CITE = ROUTE_PREFIX + '/cite'

/** 趋势采样：最多每 60 秒一条，文件保留最近 2000 行，接口最多返回最近 180 个点。 */
export const TREND_INTERVAL_MS = 60000
export const TREND_KEEP = 2000
export const TREND_RETURN = 180
/** 模型列表缓存时长（Ollama 的 /api/tags 不必每次轮询都打一遍）。 */
export const MODELS_TTL_MS = 60000
/** OCR 速率/推进判定窗口：最近 30 个采样点、15 分钟无增长算停、最近一小时算页/小时。 */
export const OCR_RATE_WINDOW = 30
export const OCR_ACTIVE_MS = 15 * 60 * 1000
export const OCR_ADVANCE_WINDOW_MS = 60 * 60 * 1000
/** Zotero 服务探测结果缓存时长（面板每 3 秒轮询，探测不能每次真跑）。 */
export const ZOTERO_DIAG_TTL_MS = 60000
const MISSING_SERVICE_SHORT = '未启用 dsh-zotero 的 library 组件（插件管理器 → dsh-zotero → 组件 library）'

const ACTIONS = Object.freeze(['sync', 'index', 'start', 'pause', 'resume', 'stop', 'minerufallback', 'minerutest'])
/** 密钥字段：不参与设置回显。 */
const SECRET_SETTING_KEYS = Object.freeze(['mineruApiToken'])
const EMPTY_MODELS = Object.freeze({ vision: Object.freeze([]), embedding: Object.freeze([]) })
const SETTINGS_KEYS = Object.freeze(Object.keys(LIBRARY_DEFAULTS))

function noStore() {
  return { headers: { 'cache-control': 'no-store' } }
}

/** 成功信封。 */
function okEnvelope(value) {
  return Response.json({ ok: true, value }, noStore())
}

/** 失败信封。 */
function failEnvelope(code, message) {
  return Response.json({ ok: false, error: { code, message } }, noStore())
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error ?? '未知错误')
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 读一个值的兜底包装：读失败返回 fallback，绝不让请求整体失败。 */
function attempt(fn, fallback) {
  try {
    return fn()
  } catch {
    return fallback
  }
}

/** 异步版的 attempt（例如 MinerU Token 测试）。 */
async function attemptAsync(fn, fallback) {
  try {
    return await fn()
  } catch {
    return fallback
  }
}

function toCount(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function warn(message) {
  try {
    if (typeof console?.warn === 'function') console.warn('[library-ui] ' + message)
  } catch {
    // 日志通道异常不能影响路由
  }
}

/**
 * 读取 POST 请求体；空体、非 JSON、数组/标量一律当 `{}`。
 * 契约要求请求体读取容错，缺参数由各路由自己给错误信封。
 */
export async function readRequestBody(req) {
  try {
    if (req && typeof req.json === 'function') {
      const body = await req.json()
      return isPlainObject(body) ? body : {}
    }
  } catch {
    // 落到下面的 req.body 兜底
  }
  try {
    const raw = req?.body
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if (!trimmed) return {}
      const parsed = JSON.parse(trimmed)
      return isPlainObject(parsed) ? parsed : {}
    }
    if (isPlainObject(raw)) return raw
  } catch {
    // 同样按空对象处理
  }
  return {}
}

/** 设置视图：严格按契约字段输出（去掉 *Source 与密钥等内部字段），缺项回落到默认值。 */
export function settingsView(settings) {
  const source = isPlainObject(settings) ? settings : {}
  const out = {}
  for (const key of SETTINGS_KEYS) {
    if (SECRET_SETTING_KEYS.includes(key)) continue
    const value = source[key]
    if (value === undefined || value === null || value === '') {
      out[key] = LIBRARY_DEFAULTS[key]
    } else {
      out[key] = value
    }
  }
  // MinerU Token 永不明文回显：只告诉界面"是否已配置"和可解析的到期时间。
  const token = String(source.mineruApiToken || '').trim()
  const expiry = tokenExpiryView(token, source.mineruTokenSetAt)
  // 库路径来自哪一层（config / settings-ui / detected / env），界面据此提示"覆盖是否生效"。
  out.vaultPathSource = typeof source.vaultPathSource === 'string' ? source.vaultPathSource : 'none'
  out.mineruApiTokenSet = Boolean(token)
  out.mineruTokenSetAt = typeof source.mineruTokenSetAt === 'string' ? source.mineruTokenSetAt : ''
  out.mineruTokenExpiresAt = expiry.at
  out.mineruTokenExpiresEstimated = expiry.estimated
  out.mineruTokenFingerprint = tokenFingerprint(token)
  return out
}

/** 趋势文件路径：`<libraryDir>/metrics.jsonl`。 */
export function metricsPath(libraryDir) {
  return join(String(libraryDir ?? ''), 'metrics.jsonl')
}

/**
 * 读趋势采样：坏行跳过，只保留契约里的五个字段。
 * 文件不存在或读失败返回 []（趋势只是展示，不能拖垮 state）。
 */
export function readMetrics(libraryDir) {
  const file = metricsPath(libraryDir)
  if (!existsSync(file)) return []
  let content
  try {
    content = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const rows = []
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const row = JSON.parse(trimmed)
      if (!isPlainObject(row)) continue
      const t = Number(row.t)
      if (!Number.isFinite(t)) continue
      rows.push({
        t,
        docs: toCount(row.docs),
        chunks: toCount(row.chunks),
        ocrPages: toCount(row.ocrPages),
        pendingPages: toCount(row.pendingPages),
      })
    } catch {
      // 单行损坏只丢这一行
    }
  }
  return rows
}

function writeMetricsAtomic(libraryDir, rows) {
  const file = metricsPath(libraryDir)
  const tmp = file + '.tmp'
  mkdirSync(libraryDir, { recursive: true })
  const body = rows.map(row => JSON.stringify(row)).join('\n')
  writeFileSync(tmp, body ? body + '\n' : '', 'utf8')
  renameSync(tmp, file)
}

/**
 * 记一次趋势采样：距上一条不足 60 秒直接跳过；超过 2000 行时只保留最近 2000 行。
 * 读写失败一律吞掉并返回原有采样，保证 state 请求不受影响。
 * @returns {Array<object>} 最终的采样行（可能已追加/截断），供 Snapshot.trend 使用
 */
export function sampleMetrics(libraryDir, sample) {
  const rows = readMetrics(libraryDir)
  const last = rows[rows.length - 1]
  const t = Number(sample?.t)
  if (last && Number.isFinite(t) && t - last.t < TREND_INTERVAL_MS) return rows
  const next = rows.concat({
    t: Number.isFinite(t) ? t : Date.now(),
    docs: toCount(sample?.docs),
    chunks: toCount(sample?.chunks),
    ocrPages: toCount(sample?.ocrPages),
    pendingPages: toCount(sample?.pendingPages),
  })
  const trimmed = next.length > TREND_KEEP ? next.slice(-TREND_KEEP) : next
  try {
    writeMetricsAtomic(libraryDir, trimmed)
  } catch {
    return rows
  }
  return trimmed
}

/**
 * 用最近最多 30 个采样点里的所有正增量（ΔocrPages>0）估算 OCR 速度，取中位数。
 * 单个采样点的一次跳跃（补跑、进程重启）会被中位数稀释；正增量不足 2 个返回 null。
 * secPerPage 取一位小数；etaHours = pendingPages * secPerPage / 3600，同样一位小数。
 */
export function estimateOcrSpeed(rows, pendingPages) {
  const samples = Array.isArray(rows) ? rows.slice(-OCR_RATE_WINDOW) : []
  const rates = []
  for (let index = 1; index < samples.length; index += 1) {
    const seconds = (Number(samples[index].t) - Number(samples[index - 1].t)) / 1000
    const donePages = Number(samples[index].ocrPages) - Number(samples[index - 1].ocrPages)
    if (seconds > 0 && donePages > 0) rates.push(seconds / donePages)
  }
  if (rates.length < 2) return { secPerPage: null, etaHours: null }
  rates.sort((a, b) => a - b)
  const middle = rates.length / 2
  const median = rates.length % 2 === 1
    ? rates[(rates.length - 1) / 2]
    : (rates[middle - 1] + rates[middle]) / 2
  const secPerPage = Math.round(median * 10) / 10
  const etaHours = Math.round(((Number(pendingPages) || 0) * secPerPage / 3600) * 10) / 10
  return { secPerPage, etaHours }
}

/**
 * 判断 OCR 是否真的在推进：最近一次 ocrPages 增长发生在 15 分钟内才算 running。
 * 同时给出最近推进时间与最近一小时的页/小时（样本不足给 null）。
 * @returns {{running:boolean, lastAdvanceAt:string|null, advancePerHour:number|null}}
 */
export function analyzeOcrProgress(rows, now = Date.now()) {
  const samples = Array.isArray(rows) ? rows : []
  let lastAdvance = null
  for (let index = samples.length - 1; index > 0; index -= 1) {
    if (Number(samples[index].ocrPages) > Number(samples[index - 1].ocrPages)) {
      lastAdvance = Number(samples[index].t)
      break
    }
  }
  const running = lastAdvance !== null && now - lastAdvance <= OCR_ACTIVE_MS
  const windowStart = now - OCR_ADVANCE_WINDOW_MS
  const recent = samples.filter(row => Number(row.t) >= windowStart)
  let advancePerHour = null
  if (recent.length >= 2) {
    const first = recent[0]
    const last = recent[recent.length - 1]
    const hours = (Number(last.t) - Number(first.t)) / 3600000
    const pages = Number(last.ocrPages) - Number(first.ocrPages)
    if (hours > 0 && pages >= 0) advancePerHour = Math.round((pages / hours) * 10) / 10
  }
  return {
    running,
    lastAdvanceAt: lastAdvance === null ? null : new Date(lastAdvance).toISOString(),
    advancePerHour,
  }
}

let modelsCache = { at: 0, value: EMPTY_MODELS }
let modelsInflight = null

/** 模型列表：缓存 60 秒；Ollama 不可用时返回空数组（契约要求不报错）。 */
export async function cachedModels(settings) {
  const now = Date.now()
  if (modelsCache.at > 0 && now - modelsCache.at < MODELS_TTL_MS) return modelsCache.value
  if (modelsInflight) return modelsInflight
  modelsInflight = (async () => {
    let value = EMPTY_MODELS
    try {
      const models = await listModels(settings)
      value = {
        vision: (models?.vision ?? []).map(item => item?.name).filter(name => typeof name === 'string' && name),
        embedding: (models?.embedding ?? []).map(item => item?.name).filter(name => typeof name === 'string' && name),
      }
    } catch {
      value = EMPTY_MODELS
    }
    modelsCache = { at: Date.now(), value }
    return value
  })()
  try {
    return await modelsInflight
  } finally {
    modelsInflight = null
  }
}

/** 把任意返回值压成一行诊断样本：JSON 化后截前 300 字符。 */
function sampleOf(value) {
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? text.slice(0, 300) : ''
  } catch {
    return ''
  }
}

let zoteroDiagCache = { at: 0, value: null }

/** 清空 Zotero 诊断缓存（测试用；下一轮还会自然过期）。 */
export function resetZoteroDiagCache() {
  zoteroDiagCache = { at: 0, value: null }
}

/** 诊断落盘路径：`<libraryDir>/zotero-diag.json`（`scripts/diagnose-zotero.mjs` 读它）。 */
export function zoteroDiagPath(libraryDir) {
  return join(String(libraryDir ?? ''), 'zotero-diag.json')
}

/**
 * 把最近一次探测结果落盘。命令行走不了运行中的 host，只能读这份快照；
 * 写失败只影响诊断脚本，绝不影响 state 请求。
 */
function persistZoteroDiag(libraryDir, diag) {
  if (!libraryDir) return
  try {
    mkdirSync(libraryDir, { recursive: true })
    const file = zoteroDiagPath(libraryDir)
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify({ ...diag, wroteAt: new Date().toISOString() }, null, 2) + '\n', 'utf8')
    renameSync(tmp, file)
  } catch {
    // 诊断快照写不进去不影响主流程
  }
}

/**
 * 探一次 Zotero 服务：`service` 缺失、`listItems` 报错、或返回空页时，都要能说明原因。
 * 结果缓存 60 秒（面板每 3 秒轮询），每次真探测后落盘一份 `zotero-diag.json`。绝不抛。
 *
 * `probe.sample` 是 `service.search` 原始返回值前 300 字符——镜像同步为 0 时，
 * 靠它区分"回包形状不对 / 权限或超时 / 确实空库"。
 * @param {object} ctx 插件上下文
 * @param {string} [libraryDir] 运行期目录；给了才落盘诊断快照
 * @returns {Promise<{service:'ok'|'missing', probe:object, checkedAt:string}>}
 */
export async function probeZotero(ctx, libraryDir) {
  const now = Date.now()
  if (zoteroDiagCache.value && now - zoteroDiagCache.at < ZOTERO_DIAG_TTL_MS) return zoteroDiagCache.value
  const checkedAt = new Date().toISOString()
  const missingHint = MISSING_SERVICE_HINT.split('，')[0] || MISSING_SERVICE_SHORT
  let value
  const reader = attempt(() => createZoteroReader(ctx), null)
  if (!reader) {
    value = {
      service: 'missing',
      probe: { total: null, items: null, error: missingHint, sample: '', ms: null, errorCode: null },
      checkedAt,
    }
  } else {
    const startedAt = Date.now()
    try {
      const page = await reader.listItems({ offset: 0, limit: 3, timeoutMs: 8000, debug: true })
      value = {
        service: 'ok',
        probe: {
          total: page.total,
          items: page.items.length,
          error: null,
          sample: sampleOf(page.raw),
          ms: page.ms ?? Date.now() - startedAt,
          errorCode: null,
        },
        checkedAt,
      }
    } catch (error) {
      const info = error && typeof error === 'object' && error.probe ? error.probe : {}
      value = {
        service: 'ok',
        probe: {
          total: null,
          items: null,
          error: errorText(error),
          sample: sampleOf(info.raw),
          ms: Number.isFinite(info.ms) ? info.ms : Date.now() - startedAt,
          errorCode: typeof error?.code === 'string' && error.code ? error.code : null,
        },
        checkedAt,
      }
    }
  }
  zoteroDiagCache = { at: now, value }
  persistZoteroDiag(libraryDir, value)
  return value
}

/** 当前活动索引 + docs.jsonl 汇总出的 index 视图（契约里的 index 字段）。 */
function indexView(controller) {
  const baseDir = controller?.baseDir
  const settings = attempt(() => controller?.settings, {})
  const model = isPlainObject(settings) ? settings.embedModel : ''
  const indexes = attempt(() => listIndexes(baseDir), [])
  const active = attempt(() => activeIndex(baseDir, model), null)
  const docs = attempt(() => readDocs(baseDir), [])
  const entry = active ? indexes.find(item => item.dir === active.dir) ?? null : null
  const meta = active?.meta ?? null
  return {
    index: {
      name: active ? basename(active.dir) : null,
      count: toCount(meta?.count),
      docs: docs.filter(doc => doc && doc.fingerprint).length,
      pages: docs.reduce((sum, doc) => sum + toCount(doc?.pages), 0),
      mb: entry ? Math.round(toCount(entry.bytes) / 1048576) : 0,
      dim: toCount(meta?.dim),
      model: meta?.model ?? null,
      updatedAt: meta?.updatedAt ?? meta?.createdAt ?? null,
    },
    docs,
  }
}

/** 进度"还新鲜"的窗口：超过这么久没有更新就当成上次运行留下的痕迹。 */
export const PROGRESS_STALE_MS = 2 * 60 * 1000

/**
 * 读并收敛进度对象。`state` 只有三种：
 *  - running：还新鲜，正在跑；
 *  - stale：写着 running 但很久没更新（进程被杀/重启），要敢说"上次中断"；
 *  - idle：正常结束。
 */
export function progressSnapshot(controller, libraryDir, now = Date.now()) {
  const raw = typeof controller?.progress === 'function' ? controller.progress() : readProgress(libraryDir)
  if (!isPlainObject(raw)) return null
  const updated = Date.parse(String(raw.updatedAt ?? ''))
  const fresh = Number.isFinite(updated) && now - updated <= PROGRESS_STALE_MS
  const rawState = String(raw.state ?? '')
  let state = ['running', 'stopped', 'paused', 'waiting-user'].includes(rawState) ? rawState : 'idle'
  if (state === 'running' && !fresh && controller?.busy !== 'index') state = 'stale'
  const pages = isPlainObject(raw.pages) ? raw.pages : {}
  const chunks = isPlainObject(raw.chunks) ? raw.chunks : {}
  const lastPage = isPlainObject(raw.lastPage) ? raw.lastPage : null
  return {
    state,
    action: raw.action ? String(raw.action) : null,
    docId: raw.docId ? String(raw.docId) : null,
    title: raw.title ? String(raw.title) : '',
    docIndex: toCount(raw.docIndex),
    docTotal: toCount(raw.docTotal),
    // 真实待办队列里的位置（跳过的不占号）；docIndex/docTotal 是本轮扫描位置。
    queueIndex: toCount(raw.queueIndex),
    queueTotal: toCount(raw.queueTotal),
    phase: raw.phase ? String(raw.phase) : '',
    pages: {
      total: toCount(pages.total),
      done: toCount(pages.done),
      ocrDone: toCount(pages.ocrDone),
      ocrTotal: toCount(pages.ocrTotal),
    },
    chunks: {
      done: toCount(chunks.done),
      total: toCount(chunks.total),
    },
    lastPage: lastPage
      ? { no: toCount(lastPage.no), ocr: lastPage.ocr === true, cached: lastPage.cached === true, seconds: Number(lastPage.seconds) || 0 }
      : null,
    lastOcrSeconds: Number(raw.lastOcrSeconds) || 0,
    ocrSecondsSum: Number(raw.ocrSecondsSum) || 0,
    ocrCount: Number(raw.ocrCount) || 0,
    startedAt: raw.startedAt ?? null,
    updatedAt: raw.updatedAt ?? null,
    message: raw.message ? String(raw.message) : '',
  }
}

/** 队列发现的缓存时长：`indexDocs()` 要 stat/readdir，面板每 3 秒轮询不能每次真扫。 */
export const QUEUE_TTL_MS = 15000
let queueCache = { at: 0, key: '', total: 0 }

/** 清空队列发现缓存（测试用；真实环境下一轮自然过期）。 */
export function resetQueueCache() {
  queueCache = { at: 0, key: '', total: 0 }
}

/** 缓存版"全库文献数"：优先 controller.indexDocs()，失败退回已索引数。 */
function discoveredDocCount(controller, fallback) {
  const key = String(controller?.baseDir || controller?.libraryDir || '') + '|' + String(controller?.vaultPath || '')
  const now = Date.now()
  if (queueCache.key === key && now - queueCache.at < QUEUE_TTL_MS) return queueCache.total
  let total = fallback
  try {
    if (typeof controller?.indexDocs === 'function') {
      const found = controller.indexDocs()
      if (Array.isArray(found)) total = found.length
    }
  } catch {
    total = fallback
  }
  queueCache = { at: now, key, total }
  return total
}

/**
 * 队列口径：回答"全库多少篇、已索引多少、还剩多少待处理、多少篇还没镜像"。
 *
 * 之前面板只显示"本轮第 i/N 篇"，N 是本轮选中的文献数（含大量会秒跳过的），
 * 不是待办数；这里把"待办"独立算出来，且不改变既有 `index` / `ocr` 字段。
 *
 * - `remainingDocs = notIndexedDocs + pendingOcrDocs`：两者互斥（有指纹才会进入
 *   docs.jsonl，needsOcr>0 的条目一定有指纹）。
 * - `mirrorMissing`：还没有笔记的文献数——02Literature 为空时这是首要诊断指标。
 * @returns {{totalDocs:number, indexedDocs:number, notIndexedDocs:number, pendingOcrDocs:number, pendingOcrPages:number, remainingDocs:number, mirrorDocs:number, mirrorMissing:number}}
 */
export function queueSummary(controller, docs, stats) {
  const list = Array.isArray(docs) ? docs : []
  const indexedDocs = list.filter(doc => doc && doc.fingerprint).length
  const totalDocs = Math.max(discoveredDocCount(controller, indexedDocs), indexedDocs)
  const pendingOcrDocs = toCount(stats?.pendingDocs)
  const notIndexedDocs = Math.max(0, totalDocs - indexedDocs)
  const stateDocs = attempt(() => controller?.state?.()?.docs, {}) ?? {}
  const mirrorDocs = Object.values(stateDocs).filter(record => record && (record.mainPdf || record.hasPdf !== false)).length
  return {
    totalDocs,
    indexedDocs,
    notIndexedDocs,
    pendingOcrDocs,
    pendingOcrPages: toCount(stats?.pendingPages),
    remainingDocs: notIndexedDocs + pendingOcrDocs,
    mirrorDocs,
    mirrorMissing: Math.max(0, totalDocs - mirrorDocs),
  }
}

/**
 * MinerU 视图：后端、Token 状态、今日额度、待确认决策。
 * Token 明文绝不返回；只给"已配置"、指纹与可解析的到期时间。
 */
export function mineruView(controller, settings, state) {
  if (typeof controller?.mineruStatus === 'function') {
    try {
      return controller.mineruStatus()
    } catch {
      // 退回到下面的本地计算
    }
  }
  const safeSettings = isPlainObject(settings) ? settings : {}
  const token = String(safeSettings.mineruApiToken || '').trim()
  const provider = attempt(() => resolveOcrProvider(safeSettings, null), token ? 'mineru' : 'ollama')
  const quota = quotaView(controller?.libraryDir, safeSettings.mineruDailyPageLimit)
  const pending = state && isPlainObject(state.pendingDecision) ? state.pendingDecision : null
  const expiry = tokenExpiryView(token, safeSettings.mineruTokenSetAt)
  return {
    provider,
    enabled: provider === 'mineru',
    tokenSet: Boolean(token),
    tokenFingerprint: tokenFingerprint(token),
    tokenSetAt: safeSettings.mineruTokenSetAt ? String(safeSettings.mineruTokenSetAt) : '',
    tokenExpiresAt: expiry.at,
    tokenExpiresEstimated: expiry.estimated,
    day: quota.day,
    pagesToday: quota.pages,
    filesToday: quota.files,
    dailyPageLimit: quota.limit,
    remainingPages: quota.remaining,
    exhausted: quota.exhausted,
    resetAt: quota.resetAt,
    waiting: Boolean(pending),
    lastError: pending ? String(pending.message || '') : '',
  }
}

/** 把持久化的 pendingDecision 收敛成气泡可用的字段（不含任何密钥）。 */
export function promptView(pending) {
  if (!isPlainObject(pending)) return null
  return {
    kind: ['token', 'quota', 'failed'].includes(pending.kind) ? pending.kind : 'quota',
    message: String(pending.message || 'MinerU 需要确认后才能继续'),
    docId: pending.docId ? String(pending.docId) : '',
    title: pending.title ? String(pending.title) : '',
    pagesNeeded: toCount(pending.pagesNeeded),
    pagesRemaining: toCount(pending.pagesRemaining),
    dailyLimit: toCount(pending.dailyLimit),
    day: pending.day ? String(pending.day) : '',
    rawCode: pending.rawCode === undefined || pending.rawCode === null ? null : String(pending.rawCode),
    at: pending.at ? String(pending.at) : null,
  }
}

/**
 * 按契约组装 Snapshot。导出出来便于单测：临时目录伪造 docs.jsonl / ocr-cache / metrics.jsonl，
 * 断言各字段与数值，不依赖真实用户目录。
 * @param {object} controller
 * @param {{ctx?:object}} [options] 用于 Zotero 服务诊断（缺省时诊断显示 service:'missing'）
 */
export async function buildSnapshot(controller, options = {}) {
  const settings = attempt(() => controller?.settings, {})
  const safeSettings = isPlainObject(settings) ? settings : {}
  const current = attempt(() => (typeof controller?.state === 'function' ? controller.state() : controller?.state), {})
  const state = isPlainObject(current) ? current : {}
  const libraryDir = controller?.libraryDir
  const rawBusy = controller?.busy ?? null
  const busy = typeof rawBusy === 'string' ? rawBusy : null

  const { index, docs } = indexView(controller)
  const stats = ocrSummary(libraryDir, docs)
  const queue = queueSummary(controller, docs, stats)
  // 镜像分母：优先用上一次同步实际扫到的 Zotero 条目数。storage 里可能多出
  // 没被 Zotero 条目引用的 PDF（371 个目录 vs 341 条条目），拿 371 当镜像分母
  // 会让「已镜像」永远差几十篇、进度条永远不满。
  const runTotal = toCount(state?.lastRunResult?.total)
  const rawTotal = Math.max(queue.mirrorDocs, runTotal)
  // Zotero 里确实存在"没有可用 PDF"的条目：它们永远不会被镜像，不能算进
  // "待镜像"，也不该出现在分母里（否则界面永远显示 344/345，像缺一篇）。
  const skippedNoPdf = toCount(state?.lastRunResult?.skippedNoPdf)
  const mirrorNoPdf = Math.min(skippedNoPdf, Math.max(0, rawTotal - queue.mirrorDocs))
  const mirrorTotal = Math.max(queue.mirrorDocs, rawTotal - mirrorNoPdf)
  const queueView = {
    ...queue,
    mirrorTotal,
    mirrorNoPdf,
    mirrorMissing: runTotal > 0
      ? Math.max(0, mirrorTotal - queue.mirrorDocs)
      : queue.mirrorMissing,
  }
  const metrics = readMetrics(libraryDir)
  const ocrSpeed = estimateOcrSpeed(metrics, stats.pendingPages)
  const ocrProgress = analyzeOcrProgress(metrics, Date.now())
  const progress = progressSnapshot(controller, libraryDir)
  // 在跑 OCR：任务槽占着 index，或进度在两分钟内真的更新过（分块/向量化阶段
  // ocrPages 不增长，只看缓存数会误报"未运行"）。没有 progress.json 的旧库
  // 退回趋势判断，行为与 2.0.0 兼容。
  const running = busy === 'index'
    || (progress !== null ? progress.state === 'running' : ocrProgress.running)
  // 速率优先级：趋势中位数（跨运行、最稳）> 本次运行平均（单页异常不会放大）>
  // 最近一页耗时（只够给个上限感觉，必须标成"最近一页"，否则 238 秒/页会被当成均值）。
  const lastPageSeconds = Number(progress?.lastOcrSeconds) > 0
    ? Number(progress.lastOcrSeconds)
    : Number(progress?.lastPage?.seconds)
  const runAvgSeconds = Number(progress?.ocrCount) > 0 && Number(progress?.ocrSecondsSum) > 0
    ? Number(progress.ocrSecondsSum) / Number(progress.ocrCount)
    : null
  const measuredSeconds = ocrSpeed.secPerPage
  const secPerPage = measuredSeconds
    ?? (runAvgSeconds !== null ? Math.round(runAvgSeconds * 10) / 10 : null)
    ?? (lastPageSeconds > 0 ? Math.round(lastPageSeconds * 10) / 10 : null)
  const rateSource = measuredSeconds !== null
    ? 'measured'
    : runAvgSeconds !== null
      ? 'run-average'
      : lastPageSeconds > 0 ? 'last-page' : null
  const etaHours = ocrSpeed.etaHours ?? (secPerPage !== null
    ? Math.round((stats.pendingPages * secPerPage / 3600) * 10) / 10
    : null)

  const at = new Date().toISOString()
  const trend = sampleMetrics(libraryDir, {
    t: Date.now(),
    docs: index.docs,
    chunks: index.count,
    ocrPages: stats.donePages,
    pendingPages: stats.pendingPages,
  })
  const models = await cachedModels(safeSettings)
  const zoteroDiag = await probeZotero(options?.ctx ?? null, libraryDir)

  return {
    at,
    vault: controller?.vaultPath ?? '',
    zotero: safeSettings.zoteroDataDir ?? '',
    baseDir: controller?.baseDir ?? '',
    state: {
      paused: state.paused === true,
      pausedAt: state.pausedAt ?? null,
      pendingEvents: toCount(state.pendingEvents),
      lastEventAt: state.lastEventAt ?? null,
      lastSyncAt: state.lastRunAt ?? null,
      // 被「停止当前任务」打断的运行：恢复时可据此自动续跑。
      interrupted: isPlainObject(state.interrupted) ? state.interrupted : null,
    },
    busy,
    // 引用库（BibTeX）：同步时从 Zotero 导出到 03Reference/library.bib；没跑过为 null。
    bib: isPlainObject(state.bib) ? state.bib : null,
    // 动作结果：act 启动时写 lastAction，后台任务结束时写 lastActionResult。
    lastAction: isPlainObject(state.lastAction) ? state.lastAction : null,
    lastActionResult: isPlainObject(state.lastActionResult) ? state.lastActionResult : null,
    index,
    // 队列口径：全库/已索引/待处理/待 OCR/未镜像，回答"还有多少篇要做"。
    queue: {
      ...queueView,
      etaHours,
    },
    // 当前/上次进度：面板用它回答"正在扫哪一篇、第几页"。
    progress,
    // MinerU 后端/Token/今日额度；prompt 非空时面板弹确认气泡。
    mineru: mineruView(controller, safeSettings, state),
    prompt: promptView(state.pendingDecision),
    ocr: {
      pendingPages: stats.pendingPages,
      donePages: stats.donePages,
      pendingDocs: stats.pendingDocs,
      failedPages: stats.failedPages,
      givenUpPages: stats.givenUpPages,
      secPerPage,
      // 这个速率从哪来：measured（跨运行中位数）/ run-average（本次平均）/
      // last-page（最近一页，仅供参考）。界面据此标注，避免把异常慢页当均值。
      rateSource,
      etaHours,
      running,
      lastAdvanceAt: ocrProgress.lastAdvanceAt,
      advancePerHour: ocrProgress.advancePerHour,
    },
    trend: trend.slice(-TREND_RETURN),
    settings: settingsView(safeSettings),
    models,
    zoteroDiag,
  }
}

/** 把动作结果收敛成客户端能直接展示的摘要（sync 看镜像计数，index 看处理数）。 */
function summarizeResult(kind, result) {
  const value = isPlainObject(result) ? result : {}
  if (kind === 'sync') {
    return {
      total: toCount(value.total),
      mirrored: toCount(value.mirrored ?? value.synced),
      unchanged: toCount(value.unchanged),
      skipped: toCount(value.skipped),
      skippedNoPdf: toCount(value.skippedNoPdf),
      failed: toCount(value.failed),
      trashed: toCount(value.trashed),
      backfilled: toCount(value.backfilled?.updated ?? value.backfilled),
      stopped: value.stopped === true,
      seconds: toCount(value.seconds),
    }
  }
  return {
    processed: toCount(value.processed),
    skipped: toCount(value.skipped),
    failed: toCount(value.failed),
    chunks: toCount(value.chunks),
    pages: toCount(value.pages),
    queueTotal: toCount(value.queueTotal),
    queueProcessed: toCount(value.queueProcessed),
    stopped: value.stopped === true,
    seconds: toCount(value.seconds),
  }
}

/** 动作记录写进 library state；写失败只影响展示，绝不能影响任务本身。 */
function recordAction(controller, patch) {
  try {
    updateState(controller?.libraryDir, patch)
  } catch {
    // 状态文件写不进去时，任务照常跑
  }
}

/**
 * 后台跑同步/建索引：立刻返回，不阻塞请求。
 * 启动时写 `lastAction`，结束时写 `lastActionResult`，客户端轮询 Snapshot 就能看到结果。
 */
function startTask(controller, kind) {
  const runner = kind === 'sync'
    ? controller?.runSync
    : (kind === 'start' ? controller?.runStart : controller?.runIndex)
  if (typeof runner !== 'function') return false
  // 新任务开始时清掉上一次的结果，避免面板把旧失败当成本次结果。
  recordAction(controller, { lastAction: { action: kind, startedAt: new Date().toISOString() }, lastActionResult: null })
  let task
  try {
    task = Promise.resolve(runner.call(controller, {}))
  } catch (error) {
    recordAction(controller, { lastActionResult: { ok: false, error: errorText(error) } })
    warn(kind + ' 启动失败：' + errorText(error))
    return false
  }
  task.then(result => {
    if (result && result.ok === false) {
      const message = String(result.error ?? '未知错误')
      recordAction(controller, { lastActionResult: { ok: false, error: message } })
      warn(kind + ' 失败：' + message)
      return
    }
    recordAction(controller, { lastActionResult: { ok: true, summary: summarizeResult(kind, result) } })
  }, error => {
    recordAction(controller, { lastActionResult: { ok: false, error: errorText(error) } })
    warn(kind + ' 失败：' + errorText(error))
  })
  return true
}

async function handleAct(controller, req) {
  const body = await readRequestBody(req)
  const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : ''
  if (!ACTIONS.includes(action)) return failEnvelope('bad-request', 'action 必须是 sync|index|start|pause|resume|stop|mineruFallback|mineruTest')
  const busy = typeof controller?.busy === 'string' ? controller.busy : null
  if (action === 'minerutest') {
    const result = await attemptAsync(() => controller.testMineruToken(), null)
    if (!result) return failEnvelope('internal', '控制器缺少 MinerU 测试能力')
    return okEnvelope({ message: String(result.message || ''), ok: result.ok === true })
  }
  if (action === 'minerufallback') {
    // 决策必须能回答：不能再被 busy 挡住。之前等待气泡时可能有事件触发的同步
    // 正在跑，点「是」只回一句"当前有任务在跑"，卡片就一直消不掉。
    const pending = attempt(() => controller.pendingDecision(), null)
    if (!pending || typeof pending !== 'object') {
      return okEnvelope({ message: 'MinerU 气泡已经处理过了，无需再次确认' })
    }
    const useLocalOcr = body.useLocalOcr === true
    const result = attempt(() => controller.respondToMineruDecision(useLocalOcr), null)
    if (!result) return failEnvelope('internal', '控制器缺少 MinerU 决策能力')
    if (result.ok === false) return failEnvelope('bad-request', result.error || '没有待确认的 MinerU 决策')
    if (result.action === 'continue') {
      // 有任务在跑时不并发起新任务：控制器会在那个任务结束后自动续跑索引。
      if (busy) return okEnvelope({ message: '已切换本地 Ollama，当前任务结束后会自动继续 OCR' })
      if (!startTask(controller, 'index')) return failEnvelope('internal', '控制器缺少 index 能力')
      return okEnvelope({ message: result.message })
    }
    return okEnvelope({ message: result.message })
  }
  if (action === 'sync' || action === 'index' || action === 'start') {
    if (busy) return okEnvelope({ message: '当前有任务在跑：' + busy })
    // 跨进程锁：命令行 scripts/build-index.mjs 可能正在跑，别让面板以为已经开始了。
    const lock = readLock(controller?.libraryDir)
    if (lock && !isLockStale(lock)) {
      return okEnvelope({ message: '已有任务在跑（' + describeLock(lock) + '），请稍后再试' })
    }
    if (action === 'start') {
      // 先做一次轻量检查：没有新文献、也没有待办时直接告知，不跑 90 秒同步。
      const check = await attemptAsync(() => controller.startCheck(), null)
      if (check && check.needsSync !== true && check.needsIndex !== true) {
        return okEnvelope({ message: '没有新文献，也没有待办任务（已索引 ' + toCount(check.indexedDocs) + ' 篇）' })
      }
      // 没有 Zotero 新条目时跳过同步，直接继续建索引。
      const kind = check && check.needsSync !== true ? 'index' : 'start'
      if (!startTask(controller, kind)) return failEnvelope('internal', '控制器缺少 ' + kind + ' 能力')
      const parts = []
      if (!check || check.needsSync !== false) parts.push('同步 Zotero 变更')
      if (check && check.needsIndex === true) {
        parts.push('建索引（' + toCount(check.unindexed) + ' 篇待索引 · ' + toCount(check.pendingOcrPages) + ' 页待 OCR）')
      }
      const prefix = check && check.needsSync === false ? '没有新文献；' : ''
      return okEnvelope({ message: prefix + '已开始：' + parts.join('，') })
    }
    if (!startTask(controller, action)) return failEnvelope('internal', '控制器缺少 ' + action + ' 能力')
    return okEnvelope({ message: action === 'sync' ? '已开始同步' : '已开始建索引' })
  }
  if (action === 'pause') {
    const next = attempt(() => controller.pause(), null)
    if (!next) return failEnvelope('internal', '暂停失败：控制器未提供 pause()')
    return okEnvelope({ message: describeState(next) })
  }
  if (action === 'stop') {
    const result = attempt(() => controller.stop(), null)
    if (!result) return failEnvelope('internal', '停止失败：控制器未提供 stop()')
    if (result.stopped === false) return okEnvelope({ message: '当前没有任务在跑' })
    return okEnvelope({ message: '正在停止当前任务（' + String(result.busy ?? '') + '）：当前页/当前批完成后结束，已完成进度已缓存。' })
  }
  if (action === 'resume') {
    const before = attempt(() => controller.state(), {})
    const safeBefore = isPlainObject(before) ? before : {}
    const pending = toCount(safeBefore.pendingEvents)
    const interrupted = isPlainObject(safeBefore.interrupted) ? safeBefore.interrupted : null
    const next = attempt(() => controller.resume(), null)
    if (!next) return failEnvelope('internal', '恢复失败：控制器未提供 resume()')
    if (pending > 0) {
      if (busy) return okEnvelope({ message: '已恢复自动同步；当前有任务在跑，积压 ' + pending + ' 次变更待处理' })
      if (startTask(controller, 'sync')) return okEnvelope({ message: '已恢复自动同步，正在补跑同步（积压 ' + pending + ' 次变更）' })
    }
    // 你确认的行为：暂停/停止前正在建索引，恢复时自动续跑（从页缓存继续）。
    if (interrupted?.action === 'index') {
      if (busy) return okEnvelope({ message: '已恢复自动同步；当前有任务在跑，稍后点『开始/继续任务』' })
      if (startTask(controller, 'index')) {
        return okEnvelope({ message: '已恢复自动同步，正在续跑被打断的建索引（已完成页有缓存）' })
      }
    }
    return okEnvelope({ message: pending > 0 ? '已恢复自动同步，积压 ' + pending + ' 次变更待处理' : '已恢复自动同步' })
  }
  return failEnvelope('bad-request', 'action 必须是 sync|index|start|pause|resume|stop|mineruFallback|mineruTest')
}

/** 读完控制器当前设置（真实 controller 的 settings 是动态读盘，保存后立即是新值）。 */
function currentSettingsOf(controller) {
  const value = attempt(() => controller?.settings, null)
  if (isPlainObject(value)) return value
  return attempt(() => resolveLibrarySettings(controller?.platformConfig ?? {}, { vaultPath: controller?.vaultPath }), {})
}

async function handleSettings(controller, req) {
  const body = await readRequestBody(req)
  if (!isPlainObject(body.patch)) return failEnvelope('bad-request', 'patch 必须是对象')
  const patch = { ...body.patch }
  // 保存时间由服务端写，客户端改不了（伪造它只会让"90 天估算"失真）。
  delete patch.mineruTokenSetAt
  let clearToken = false
  if (Object.prototype.hasOwnProperty.call(patch, 'mineruApiToken')) {
    const raw = patch.mineruApiToken
    delete patch.mineruApiToken
    if (typeof raw === 'string') {
      const token = raw.trim()
      if (token.length > 4096) return failEnvelope('bad-request', 'MinerU Token 过长')
      if (token) {
        patch.mineruApiToken = token
        // 官方 Token 有效期 90 天，保存时刻是唯一可用的估算起点。
        patch.mineruTokenSetAt = new Date().toISOString()
      } else {
        clearToken = true
      }
    } else if (raw !== undefined && raw !== null) {
      return failEnvelope('bad-request', 'mineruApiToken 必须是字符串')
    }
  }
  try {
    writeSettingsOverride(controller?.libraryDir, patch)
    if (clearToken) clearSettingsOverride(controller?.libraryDir, ['mineruApiToken', 'mineruTokenSetAt'])
  } catch (error) {
    return failEnvelope('io', '设置保存失败：' + errorText(error))
  }
  return okEnvelope(settingsView(currentSettingsOf(controller)))
}

/**
 * 检测候选库目录：默认检测当前生效的库（body.path 为空时）。
 * 只读检查，不落盘、不改任何设置。
 */
async function handleVaultCheck(controller, req) {
  const body = await readRequestBody(req)
  const settings = currentSettingsOf(controller)
  const candidate = typeof body.path === 'string' && body.path.trim()
    ? body.path.trim()
    : String(controller?.vaultPath || settings.vaultPath || '')
  return okEnvelope(inspectVault(candidate, {
    zoteroDataDir: settings.zoteroDataDir,
    embedModel: settings.embedModel,
  }))
}

/**
 * 检测通过后保存库位置：写进**当前生效库**的 `settings-ui.json` 的 vaultPath。
 * 解析优先级里 config 高于界面覆盖，所以来源是 config 时明确拒绝，不假装保存成功。
 * 保存后需要重新加载插件（或重启 DSH）才会用新库初始化。
 */
async function handleVaultSet(controller, req) {
  const body = await readRequestBody(req)
  const target = typeof body.path === 'string' ? body.path.trim() : ''
  if (!target) return failEnvelope('bad-request', 'path 必须是非空字符串')
  const settings = currentSettingsOf(controller)
  const report = inspectVault(target, {
    zoteroDataDir: settings.zoteroDataDir,
    embedModel: settings.embedModel,
  })
  if (!report.ok) return okEnvelope({ saved: false, restartRequired: false, report, vaultPath: report.path })
  const current = String(controller?.vaultPath || settings.vaultPath || '')
  const samePath = current !== '' && resolve(current) === resolve(report.path)
  if (samePath) return okEnvelope({ saved: true, restartRequired: false, report, vaultPath: report.path, source: settings.vaultPathSource })
  if (settings.vaultPathSource === 'config') {
    return failEnvelope('config-wins',
      '库路径来自插件配置文件（vaultPath 字段），界面覆盖不会生效：请到插件配置里改，或先清空配置里的 vaultPath。')
  }
  try {
    writeSettingsOverride(controller?.libraryDir, { vaultPath: report.path })
  } catch (error) {
    return failEnvelope('io', '保存知识库路径失败：' + errorText(error))
  }
  return okEnvelope({ saved: true, restartRequired: true, report, vaultPath: report.path, source: 'settings-ui' })
}

/**
 * 引用详情：按 `lit_search` 返回的 searchId 回查本轮命中。
 * searchId 只保留在进程内存（最近 20 次检索），DSH 重启后返回 expired，
 * 前端据此提示"重新检索"而不是显示空数据。
 */
async function handleCite(controller, req) {
  const body = await readRequestBody(req)
  const record = typeof controller?.retainedSearch === 'function'
    ? controller.retainedSearch(body?.searchId)
    : null
  if (!record) {
    return failEnvelope('expired', '这次检索已经过期（插件重启或超出最近 20 次检索），请重新检索。')
  }
  const hits = Array.isArray(record.hits) ? record.hits : []
  const items = hits.map((hit, index) => ({
    index,
    rank: Number(hit?.rank) || index + 1,
    docId: String(hit?.docId ?? ''),
    notePath: String(hit?.notePath ?? ''),
    page: Number(hit?.page) || 0,
    heading: String(hit?.heading ?? ''),
    title: String(hit?.title ?? ''),
    citekey: String(hit?.citekey ?? ''),
    citation: String(hit?.citation ?? ''),
    snippet: String(hit?.text ?? '').replace(/\s+/g, ' ').slice(0, 400),
    text: String(hit?.text ?? '').replace(/\s+/g, ' ').slice(0, 800),
  }))
  const rawIndex = Number.isInteger(body?.index) ? Number(body.index) : -1
  const selectedIndex = rawIndex >= 0 && rawIndex < items.length ? rawIndex : null
  return okEnvelope({
    searchId: record.id,
    query: record.query,
    took: record.took,
    count: record.count,
    at: record.at,
    items,
    selectedIndex,
  })
}

/** 包一层 try/catch：任何路由异常都回 {ok:false} 信封，不让 host 500。 */
function safeHandler(handler) {  return async req => {
    try {
      return await handler(req)
    } catch (error) {
      return failEnvelope('internal', errorText(error))
    }
  }
}

function safeGet(ctx, name) {
  try {
    return ctx.get(name) ?? null
  } catch {
    return null
  }
}

/**
 * 写一个"UI 路由已挂上"的标记文件。
 *
 * 目的只有一个：从进程外面能确认这次启动真的加载了带界面的版本，
 * 而不是"插件行显示 active 但跑的是旧代码"。
 */
function writeUiReadyMarker(controller) {
  try {
    const dir = controller?.libraryDir
    if (!dir) return
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ui-ready.json'), JSON.stringify({
      at: new Date().toISOString(),
      routes: [ROUTE_STATE, ROUTE_ACT, ROUTE_SETTINGS, ROUTE_MODELS, ROUTE_VAULT_CHECK, ROUTE_VAULT_SET, ROUTE_CITE],
      pid: process.pid,
      build: '2.3.0-ui',
    }, null, 2), 'utf8')
  } catch {
    // 标记写不进去不影响路由
  }
}

/**
 * 注册界面路由，返回统一清理函数。
 * `connection` 服务不存在时静默跳过（不影响文献子系统的其他功能）。
 */
export function registerUiRoutes(controller, ctx) {
  const disposers = []
  if (!ctx || typeof ctx.inject !== 'function') return () => {}
  const logError = (message, error) => {
    try {
      const logger = ctx.logger ?? console
      if (logger && typeof logger.error === 'function') logger.error('[library-ui] ' + message + '：' + errorText(error))
    } catch {
      // 日志失败不影响路由
    }
  }

  const stateHandler = safeHandler(async () => okEnvelope(await buildSnapshot(controller, { ctx })))
  const actHandler = safeHandler(req => handleAct(controller, req))
  const settingsHandler = safeHandler(req => handleSettings(controller, req))
  const vaultCheckHandler = safeHandler(req => handleVaultCheck(controller, req))
  const vaultSetHandler = safeHandler(req => handleVaultSet(controller, req))
  const citeHandler = safeHandler(req => handleCite(controller, req))
  const modelsHandler = safeHandler(async () => okEnvelope(await cachedModels(currentSettingsOf(controller))))

  const mount = (injected, connection, path, handler, label) => {
    if (!connection || typeof connection.fetch?.register !== 'function') return
    try {
      const dispose = injected.effect(() => connection.fetch.register({
        path,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: handler,
      }), label)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      logError('路由注册失败 ' + path, error)
    }
  }

  try {
    const disposeInject = ctx.inject(['connection'], c => {
      const connection = safeGet(c, 'connection')
      if (!connection || typeof connection.fetch?.register !== 'function') return
      mount(c, connection, ROUTE_STATE, stateHandler, 'obsidian-knowledge-evo: state route')
      mount(c, connection, ROUTE_ACT, actHandler, 'obsidian-knowledge-evo: act route')
      mount(c, connection, ROUTE_SETTINGS, settingsHandler, 'obsidian-knowledge-evo: settings route')
      mount(c, connection, ROUTE_MODELS, modelsHandler, 'obsidian-knowledge-evo: models route')
      mount(c, connection, ROUTE_VAULT_CHECK, vaultCheckHandler, 'obsidian-knowledge-evo: vault-check route')
      mount(c, connection, ROUTE_VAULT_SET, vaultSetHandler, 'obsidian-knowledge-evo: vault-set route')
      mount(c, connection, ROUTE_CITE, citeHandler, 'obsidian-knowledge-evo: cite route')
      // 落地标记：装完没重启、或路由因故没挂上时，排查只看这一个文件就够。
      // 只有真的挂到了路由才写，避免"看起来已就绪"的假象。
      if (disposers.length > 0) writeUiReadyMarker(controller)
    })
    if (typeof disposeInject === 'function') disposers.push(disposeInject)
  } catch (error) {
    logError('connection 注入失败', error)
  }

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // 单条清理失败不影响其他清理
      }
    }
  }
}
