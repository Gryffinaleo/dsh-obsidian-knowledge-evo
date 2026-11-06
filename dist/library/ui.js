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
import { basename, join } from 'node:path'
import { activeIndex, listIndexes, readDocs } from './index-store.js'
import { describeLock, isLockStale, readLock } from './lock.js'
import { countOcrCachePages, ocrSummary } from './ocr-stats.js'
import { listModels } from './pipeline.js'
import { readProgress } from './progress.js'
import { LIBRARY_DEFAULTS, readSettingsOverride, resolveLibrarySettings, writeSettingsOverride } from './settings.js'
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

const ACTIONS = Object.freeze(['sync', 'index', 'pause', 'resume'])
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

/** 设置视图：严格按契约字段输出（去掉 *Source 等内部字段），缺项回落到默认值。 */
export function settingsView(settings) {
  const source = isPlainObject(settings) ? settings : {}
  const out = {}
  for (const key of SETTINGS_KEYS) {
    const value = source[key]
    if (value === undefined || value === null || value === '') {
      out[key] = LIBRARY_DEFAULTS[key]
    } else {
      out[key] = value
    }
  }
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
  let state = raw.state === 'running' ? 'running' : 'idle'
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
    startedAt: raw.startedAt ?? null,
    updatedAt: raw.updatedAt ?? null,
    message: raw.message ? String(raw.message) : '',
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
  const metrics = readMetrics(libraryDir)
  const ocrSpeed = estimateOcrSpeed(metrics, stats.pendingPages)
  const ocrProgress = analyzeOcrProgress(metrics, Date.now())
  const progress = progressSnapshot(controller, libraryDir)
  // 在跑 OCR：任务槽占着 index，或进度在两分钟内真的更新过（分块/向量化阶段
  // ocrPages 不增长，只看缓存数会误报"未运行"）。没有 progress.json 的旧库
  // 退回趋势判断，行为与 2.0.0 兼容。
  const running = busy === 'index'
    || (progress !== null ? progress.state === 'running' : ocrProgress.running)
  // 速率没攒够采样点时，用最近一次真实 OCR 的耗时兜底，ETA 立刻可读。
  const lastPageSeconds = Number(progress?.lastOcrSeconds) > 0
    ? Number(progress.lastOcrSeconds)
    : Number(progress?.lastPage?.seconds)
  const secPerPage = ocrSpeed.secPerPage ?? (lastPageSeconds > 0 ? Math.round(lastPageSeconds * 10) / 10 : null)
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
    },
    busy,
    // 动作结果：act 启动时写 lastAction，后台任务结束时写 lastActionResult。
    lastAction: isPlainObject(state.lastAction) ? state.lastAction : null,
    lastActionResult: isPlainObject(state.lastActionResult) ? state.lastActionResult : null,
    index,
    // 当前/上次进度：面板用它回答"正在扫哪一篇、第几页"。
    progress,
    ocr: {
      pendingPages: stats.pendingPages,
      donePages: stats.donePages,
      pendingDocs: stats.pendingDocs,
      failedPages: stats.failedPages,
      givenUpPages: stats.givenUpPages,
      secPerPage,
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
      failed: toCount(value.failed),
      trashed: toCount(value.trashed),
      seconds: toCount(value.seconds),
    }
  }
  return {
    processed: toCount(value.processed),
    skipped: toCount(value.skipped),
    failed: toCount(value.failed),
    chunks: toCount(value.chunks),
    pages: toCount(value.pages),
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
  const runner = kind === 'sync' ? controller?.runSync : controller?.runIndex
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
  if (!ACTIONS.includes(action)) return failEnvelope('bad-request', 'action 必须是 sync|index|pause|resume')
  const busy = typeof controller?.busy === 'string' ? controller.busy : null
  if (action === 'sync' || action === 'index') {
    if (busy) return okEnvelope({ message: '当前有任务在跑：' + busy })
    if (action === 'index') {
      // 跨进程锁：命令行 scripts/build-index.mjs 可能正在跑，别让面板以为已经开始了。
      const lock = readLock(controller?.libraryDir)
      if (lock && !isLockStale(lock)) {
        return okEnvelope({ message: '已有任务在跑（' + describeLock(lock) + '），请稍后再试' })
      }
    }
    if (!startTask(controller, action)) return failEnvelope('internal', '控制器缺少 ' + action + ' 能力')
    return okEnvelope({ message: action === 'sync' ? '已开始同步' : '已开始建索引' })
  }
  if (action === 'pause') {
    const next = attempt(() => controller.pause(), null)
    if (!next) return failEnvelope('internal', '暂停失败：控制器未提供 pause()')
    return okEnvelope({ message: describeState(next) })
  }
  if (action === 'resume') {
    const before = attempt(() => controller.state(), {})
    const pending = toCount(isPlainObject(before) ? before.pendingEvents : 0)
    const next = attempt(() => controller.resume(), null)
    if (!next) return failEnvelope('internal', '恢复失败：控制器未提供 resume()')
    if (pending === 0) return okEnvelope({ message: '已恢复' })
    if (busy) return okEnvelope({ message: '已恢复；当前有任务在跑，积压 ' + pending + ' 次变更待处理' })
    if (startTask(controller, 'sync')) return okEnvelope({ message: '已恢复，正在补跑同步（积压 ' + pending + ' 次变更）' })
    return okEnvelope({ message: '已恢复，积压 ' + pending + ' 次变更待处理' })
  }
  return failEnvelope('bad-request', 'action 必须是 sync|index|pause|resume')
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
  try {
    writeSettingsOverride(controller?.libraryDir, body.patch)
  } catch (error) {
    return failEnvelope('io', '设置保存失败：' + errorText(error))
  }
  return okEnvelope(settingsView(currentSettingsOf(controller)))
}

/** 包一层 try/catch：任何路由异常都回 {ok:false} 信封，不让 host 500。 */
function safeHandler(handler) {
  return async req => {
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
      routes: [ROUTE_STATE, ROUTE_ACT, ROUTE_SETTINGS, ROUTE_MODELS],
      pid: process.pid,
      build: '2.0.1-ui',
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
