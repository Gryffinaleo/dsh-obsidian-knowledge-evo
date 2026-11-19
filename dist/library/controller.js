/**
 * 文献子系统的运行时控制器：把索引、镜像、检索、暂停/恢复串成一个对象，
 * 再把它暴露成 `lit_*` 工具与 `/obsidian` 命令。
 *
 * 三条硬规则在这里落地：
 *  1. **事件驱动**：只有 Zotero 数据目录出现变动才同步（`watch.ts`），没有任何周期定时器；
 *     插件加载后最多补跑一次，可通过配置关掉。
 *  2. **可暂停**：暂停只累计待处理次数，不改文件；恢复时一次性排空。
 *  3. **不重叠**：同一时刻只允许一个同步/建索引任务在跑，重复触发只记录计数。
 *
 * @module dsh-obsidian-knowledge-evo/library/controller
 */
import { randomUUID } from 'node:crypto'
import { existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { VECTOR_DIR } from './detect.js'
import { backfillDocMetadata, listIndexes, readDocs } from './index-store.js'
import { acquireLock, isLockStale, readLock, releaseLock } from './lock.js'
import { ocrSummary } from './ocr-stats.js'
import {
  CHUNKER_VERSION,
  buildIndex,
  buildSupplementaryIndex,
  discoverStorageDocs,
  doctorReport,
  ensureRuntime,
  listModels,
  resolveOcrProvider,
  resolvePython,
  runtimePaths,
  searchIndex,
  stopFilePath,
} from './pipeline.js'
import { MineruClient } from './mineru-client.js'
import { quotaView, recordUsage, tokenExpiryView, tokenFingerprint } from './mineru-quota.js'
import { renderIndexStatus, updateNoteStatus } from './note-status.js'
import { appendProgressLog, createProgressWriter, formatProgressLine, readProgress } from './progress.js'
import { describeState, readState, updateState, writeDocsMap } from './state.js'
import { resolveLibrarySettings } from './settings.js'
import { syncLibrary } from './sync.js'
import { createTaskSlot } from './task-slot.js'
import { MISSING_SERVICE_HINT, createZoteroReader } from './zotero.js'
import { watchZotero } from './watch.js'

/** 工具返回纯文本：模型读得到的才是有效产出。 */
function text(value) {
  return String(value ?? '')
}

function bullet(rows) {
  return rows.filter(Boolean).map(row => '- ' + row).join('\n')
}

/**
 * 从镜像结果里挑出可回填 docs.jsonl 的元数据。
 * 只带"笔记已存在"的条目：没有笔记的条目回填 notePath 没有意义。
 */
export function mirrorMetadataForBackfill(docs) {
  const source = docs && typeof docs === 'object' ? docs : {}
  const out = {}
  for (const [docId, record] of Object.entries(source)) {
    if (!docId || !record || typeof record !== 'object' || !record.notePath) continue
    out[docId] = {
      itemKey: record.itemKey ?? '',
      citekey: record.citekey ?? '',
      title: record.title ?? '',
      author: record.author ?? '',
      year: record.year ?? '',
      notePath: record.notePath ?? '',
      pdfStem: record.pdfStem ?? '',
    }
  }
  return out
}

/**
 * @param {{ctx:object, settings:object, platformConfig?:object, vaultPath:string, libraryDir:string, logger?:object}} options
 */
export function createLibraryController(options) {
  const { ctx, vaultPath, libraryDir } = options
  const logger = options.logger ?? console
  const baseDir = join(vaultPath, VECTOR_DIR)
  const runtime = ensureRuntime(runtimePaths({ VAULT: vaultPath, LIBRARY: libraryDir, LIBRARY_LOGS: join(libraryDir, 'logs') }))
  const slot = createTaskSlot()
  const progress = createProgressWriter(libraryDir)
  let cachedPython = null
  // 「停止当前任务」的进程内信号：python 逐页/逐批检查 stop.flag，宿主在篇间检查它。
  let stopRequested = false
  // 本次任务临时把 OCR 后端切到 Ollama（用户在额度气泡里选"是"）。
  let ocrProviderOverride = null
  // 用户确认"是"时正好有别的任务占着锁：等那个任务结束再自动续跑索引。
  let autoResumeIndex = false
  let decisionTimer = null
  const counters = { events: 0, syncs: 0, indexRuns: 0 }
  /**
   * 最近的 lit_search 结果：引用卡片/侧边栏按 searchId 回查命中内容。
   * 只存内存（LRU 20 条）：DSH 重启后旧 searchId 失效，前端显示"检索已过期"。
   */
  const RECENT_SEARCH_LIMIT = 20
  const recentSearches = new Map()
  function retainSearch(result) {
    const id = randomUUID().slice(0, 8)
    recentSearches.set(id, {
      id,
      query: String(result?.query ?? ''),
      took: Number(result?.took) || 0,
      count: Number(result?.count) || 0,
      at: new Date().toISOString(),
      hits: Array.isArray(result?.hits) ? result.hits : [],
    })
    while (recentSearches.size > RECENT_SEARCH_LIMIT) {
      const oldest = recentSearches.keys().next().value
      if (oldest === undefined) break
      recentSearches.delete(oldest)
    }
    return id
  }
  function retainedSearch(id) {
    const key = String(id ?? '').trim()
    return key ? recentSearches.get(key) ?? null : null
  }

  /**
   * 本次生效的 OCR 后端覆盖。
   *
   * 内存变量只覆盖"进程里已经排好队的那次运行"；如果用户在别的任务还在跑的
   * 时候确认气泡，等那个任务走到建索引那一步时内存变量可能已经清掉了，所以
   * 还要落盘一份，由 `runIndex` 在真正开始时读取、用完后清掉。
   *
   * `docId` 非空时只对那一篇生效：MinerU 单篇解析失败时用户点"是"是为了补这
   * 一篇的几页，不该让后面整本扫描书都改走本地 OCR（一本 972 页的书会多跑 5 小时）。
   */
  function currentOcrOverride() {
    if (ocrProviderOverride) return ocrProviderOverride
    const persisted = readState(libraryDir).ocrOverride
    if (!persisted || persisted.provider !== 'ollama') return null
    // 落盘覆盖只作短期续跑用：超过 10 分钟还没新的建索引任务认领，就当它过期，
    // 免得很久以后用户手动开始任务时莫名其妙全走本地 OCR。
    const at = Date.parse(String(persisted.at || ''))
    if (!Number.isFinite(at) || Date.now() - at > 10 * 60 * 1000) return null
    return { provider: 'ollama', docId: persisted.docId ? String(persisted.docId) : '' }
  }

  function clearOcrOverride() {
    ocrProviderOverride = null
    try {
      if (readState(libraryDir).ocrOverride) updateState(libraryDir, { ocrOverride: null })
    } catch {
      // 清理失败只会让下一次任务多用一次本地 OCR，不影响正确性
    }
  }

  function clearStopSignal() {
    stopRequested = false
    try {
      const file = stopFilePath(runtime)
      if (existsSync(file)) unlinkSync(file)
    } catch {
      // 删不掉标记不影响任务：下一次开始时会先重置信号
    }
  }

  /**
   * 停止当前任务（不是暂停自动同步）：写停止标记 + state.interrupted，
   * 让正在跑的 python 在下一页/下一批边界退出，已完成的页缓存全部保留。
   */
  function requestStop() {
    const busy = slot.busy
    if (!busy) return { stopped: false, busy: null }
    stopRequested = true
    try {
      writeFileSync(stopFilePath(runtime), new Date().toISOString() + '\n', 'utf8')
    } catch {
      // 写不进停止标记时仍有进程内信号兜底（篇边界）
    }
    const interrupted = { action: busy, at: new Date().toISOString(), docId: progress.current()?.docId ?? null }
    try {
      updateState(libraryDir, { interrupted })
    } catch {
      // 状态写不进去不影响停止
    }
    progress.update({ state: 'stopped', message: '正在停止：当前页/当前批完成后结束（已完成进度已缓存）' })
    progress.flush()
    return { stopped: true, busy, interrupted }
  }

  function clearInterrupted() {
    try {
      updateState(libraryDir, { interrupted: null })
    } catch {
      // 清理失败只影响"恢复自动续跑"，不影响任务本身
    }
  }

  // ── MinerU 额度/Token 决策 ─────────────────────────────────────────────
  function clearDecisionTimer() {
    if (decisionTimer) {
      clearTimeout(decisionTimer)
      decisionTimer = null
    }
  }

  /** 当前待确认决策（来自 library-state.json；重启后仍能看到气泡）。 */
  function pendingDecision() {
    const value = readState(libraryDir).pendingDecision
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  }

  function clearPendingDecision() {
    clearDecisionTimer()
    try {
      updateState(libraryDir, { pendingDecision: null })
    } catch {
      // 清理失败最多让气泡多显示一次
    }
  }

  /**
   * 给一个待确认决策挂超时：到点仍未回答就按"否"处理（停任务+暂停同步）。
   * 进程重启后也会用持久化的 pendingDecision 重新挂一次。
   */
  function armDecisionTimeout(decision) {
    clearDecisionTimer()
    const timeoutMs = Number(currentSettings().mineruDecisionTimeoutMs)
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return
    decisionTimer = setTimeout(() => {
      decisionTimer = null
      const current = pendingDecision()
      if (!current || current.at !== decision.at) return
      clearPendingDecision()
      progress.update({ state: 'stopped', phase: 'stopped', message: '等待确认超时：已停止任务并暂停自动同步' })
      progress.flush()
      try { controller.pause() } catch { /* 忽略 */ }
    }, timeoutMs)
    if (typeof decisionTimer.unref === 'function') decisionTimer.unref()
  }

  /**
   * 写入待确认决策并暂停队列（不关锁：任务已经停在篇边界，随时可继续）。
   */
  function setPendingDecision(payload) {
    const decision = { ...payload, at: new Date().toISOString() }
    try {
      updateState(libraryDir, { pendingDecision: decision })
    } catch {
      // 状态写不进去时仍显示本次会话内的进度提示
    }
    progress.update({
      state: 'waiting-user',
      phase: 'mineru:decision',
      message: String(decision.message || '等待确认：是否改用本地 Ollama 继续？'),
    })
    progress.flush()
    armDecisionTimeout(decision)
    return decision
  }

  /**
   * 回答 MinerU 决策。
   * @param {boolean} useLocalOcr true = 本次任务改用 Ollama 继续；false = 停止任务并暂停自动同步
   * @returns {{ok:boolean, action:'continue'|'stopped', message:string, error?:string}}
   */
  function respondToMineruDecision(useLocalOcr) {
    const current = pendingDecision()
    if (!current) return { ok: false, action: 'stopped', error: '没有待确认的 MinerU 决策', message: '没有待确认的 MinerU 决策' }
    const kind = String(current.kind || '')
    clearPendingDecision()
    if (useLocalOcr === true) {
      // 解析失败只补出问题的那一篇；额度/Token 问题才整轮改走本地 OCR。
      const overrideDocId = kind === 'failed' ? String(current.docId || '') : ''
      ocrProviderOverride = { provider: 'ollama', docId: overrideDocId }
      // 落盘一份：用户可能在别的任务还在跑时确认，等它走到建索引那一步再读。
      try {
        updateState(libraryDir, {
          ocrOverride: { provider: 'ollama', docId: overrideDocId, at: new Date().toISOString() },
        })
      } catch {
        // 写不进状态时仍靠内存变量，本次运行照样生效
      }
      progress.update({ state: 'idle', phase: 'start', message: '已切换本地 Ollama，继续 OCR 并建索引' })
      progress.flush()
      // 别的任务还占着锁：等它结束后自动续跑索引，别让用户再点一次。
      if (slot.busy) autoResumeIndex = true
      return { ok: true, action: 'continue', message: '已切换本地 Ollama，继续 OCR 并建索引' }
    }
    // MinerU 解析失败时选“否”：保持空闲，不启动本地 OCR，也不改动自动同步开关。
    if (kind === 'failed') {
      progress.update({ state: 'idle', phase: 'stopped', message: '已保持空闲：未启动本地 OCR，任务未开始' })
      progress.flush()
      try { if (slot.busy) requestStop() } catch { /* 忽略 */ }
      return { ok: true, action: 'stopped', message: '已保持空闲，未启动本地 OCR' }
    }
    progress.update({ state: 'stopped', phase: 'stopped', message: '已停止：MinerU 不可用，自动同步已暂停' })
    progress.flush()
    // 理论上等待确认时没有任务在跑；若用户手动又起了任务，这里也一并停掉。
    try { if (slot.busy) requestStop() } catch { /* 忽略 */ }
    try { controller.pause() } catch { /* 暂停失败只影响自动同步 */ }
    return { ok: true, action: 'stopped', message: '已停止当前任务，并暂停自动同步' }
  }

  /** 面板/工具用的 MinerU 状态：后端、Token 是否配置、今日额度、待决策。 */
  function mineruStatus() {
    const settings = currentSettings()
    const provider = resolveOcrProvider(settings, ocrProviderOverride ? ocrProviderOverride.provider : null)
    const quota = quotaView(libraryDir, settings.mineruDailyPageLimit)
    const pending = pendingDecision()
    const expiry = tokenExpiryView(settings.mineruApiToken, settings.mineruTokenSetAt)
    return {
      provider,
      enabled: provider === 'mineru',
      tokenSet: Boolean(String(settings.mineruApiToken || '').trim()),
      tokenFingerprint: tokenFingerprint(settings.mineruApiToken),
      tokenSetAt: settings.mineruTokenSetAt || '',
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

  /** 设置页「测试 Token」：提交官方 1 页演示 PDF（消耗 1 页额度）。 */
  async function testMineruToken() {
    const settings = currentSettings()
    const token = String(settings.mineruApiToken || '').trim()
    if (!token) return { ok: false, message: '尚未填写 MinerU Token。' }
    const client = new MineruClient({
      baseUrl: settings.mineruBaseUrl,
      token,
      pollIntervalMs: settings.mineruPollIntervalMs,
      requestTimeoutMs: settings.mineruRequestTimeoutMs,
    })
    const result = await client.testToken()
    if (result.ok) {
      try { recordUsage(libraryDir, { pages: 1, files: 1, token }) } catch { /* 记账失败不影响测试结果 */ }
      return { ok: true, message: String(result.message || 'Token 有效。') }
    }
    return { ok: false, message: String(result.message || 'Token 测试失败。') }
  }

  /** 上次进程异常退出会留下"只有 lastAction、没有结果"的记录；启动时补一条中断说明。 */
  function recoverInterruptedRun() {
    const current = readState(libraryDir)
    if (!current.lastAction || current.lastActionResult) return
    const lock = readLock(libraryDir)
    if (lock && !isLockStale(lock)) return // 另一个进程还在跑，别乱写
    try {
      updateState(libraryDir, {
        lastActionResult: { ok: false, error: '上次运行被中断（进程退出或重启）', at: new Date().toISOString() },
      })
    } catch {
      // 状态文件写不进去不影响启动
    }
  }
  recoverInterruptedRun()
  // 进程重启后，持久化的 MinerU 待确认决策要重新挂超时，否则气泡会永久悬着。
  try {
    const persistedDecision = pendingDecision()
    if (persistedDecision) armDecisionTimeout(persistedDecision)
  } catch {
    // 读取失败不阻断启动
  }

  /** 把一次进度事件合并进 progress.json，并把逐页日志落盘。 */
  function trackProgress(event) {
    if (!event || typeof event !== 'object') return
    const rawPhase = String(event.phase || '')
    const phase = rawPhase === 'embed:chunk' ? 'embed' : rawPhase
    const patch = { phase }
    if (event.docId) patch.docId = String(event.docId)
    if (event.title) patch.title = String(event.title)
    if (Number(event.index) > 0) patch.docIndex = Number(event.index)
    if (Number(event.total) > 0) patch.docTotal = Number(event.total)
    // 待办队列位置：跳过的不占号，与"本轮扫描位置"分开记。
    if (Number(event.queueIndex) > 0) patch.queueIndex = Number(event.queueIndex)
    if (Number(event.queueTotal) > 0) patch.queueTotal = Number(event.queueTotal)
    if (event.error) patch.message = String(event.error)
    const pages = {}
    if (Number(event.pages) > 0) pages.total = Number(event.pages)
    if (Number(event.page) > 0) pages.done = Number(event.page)
    if (Number(event.ocrDone) >= 0) pages.ocrDone = Number(event.ocrDone)
    if (Number(event.ocrTotal) >= 0) pages.ocrTotal = Number(event.ocrTotal)
    if (rawPhase === 'extract:reuse' && Number(event.pages) > 0) pages.total = Number(event.pages)
    const existing = progress.current() || {}
    patch.pages = { ...(existing.pages || {}), ...pages }
    const chunks = {}
    if (Number(event.chunksDone) >= 0 && Number(event.chunksTotal) > 0) {
      chunks.done = Number(event.chunksDone)
      chunks.total = Number(event.chunksTotal)
    }
    if (Object.keys(chunks).length) patch.chunks = { ...(existing.chunks || {}), ...chunks }
    if (rawPhase === 'extract:page') {
      patch.lastPage = {
        no: Number(event.page) || 0,
        ocr: event.ocr === true,
        cached: event.cached === true,
        seconds: Number(event.elapsed) || 0,
      }
      // 最近一页可能是纯文本页（耗时 0）；速率回退要用真正 OCR 的那一页耗时。
      if (event.ocr === true && Number(event.elapsed) > 0) {
        patch.lastOcrSeconds = Number(event.elapsed)
        // 同时累计本次运行的 OCR 总耗时/页数：单页可能是表格异常慢的 200+ 秒，
        // 用"本次平均"给面板一个比"最近一页"稳得多的速率。
        patch.ocrSecondsSum = (Number(existing.ocrSecondsSum) || 0) + Number(event.elapsed)
        patch.ocrCount = (Number(existing.ocrCount) || 0) + 1
      }
    }
    const next = progress.update(patch)
    if (rawPhase === 'extract:doc') {
      // 与 start 行区分开：一行说"这篇共多少页、要 OCR 多少页"。
      appendProgressLog(libraryDir, [next.docId, '共 ' + (Number(event.pages) || 0) + ' 页，需 OCR ' + (Number(event.ocrTotal) || 0) + ' 页'].filter(Boolean).join(' '))
    } else if (rawPhase === 'start' || rawPhase === 'extract:page' || rawPhase === 'error') {
      const line = formatProgressLine(next)
      if (line) appendProgressLog(libraryDir, line)
    }
  }

  function beginProgress(kind) {
    progress.update({
      state: 'running',
      action: kind,
      startedAt: new Date().toISOString(),
      phase: 'start',
      docId: null,
      title: '',
      docIndex: 0,
      docTotal: 0,
      queueIndex: 0,
      queueTotal: 0,
      pages: { done: 0, total: 0, ocrDone: 0, ocrTotal: 0 },
      chunks: { done: 0, total: 0 },
      lastPage: null,
      lastOcrSeconds: 0,
      ocrSecondsSum: 0,
      ocrCount: 0,
      message: null,
    })
  }

  /**
   * 运行期设置：每次用到都重新解析，界面保存的 settings-ui.json 因此立即生效。
   * 给了 platformConfig 时按「配置 > 界面覆盖 > 环境变量 > 自动发现 > 默认」解析；
   * 只传 settings 的旧调用方保持原有行为。
   */
  function currentSettings() {
    if (options.platformConfig !== undefined) return resolveLibrarySettings(options.platformConfig, { vaultPath })
    return options.settings ?? resolveLibrarySettings(undefined, { vaultPath })
  }

  const state = () => readState(libraryDir)

  async function python() {
    if (cachedPython) return cachedPython
    cachedPython = await resolvePython(currentSettings())
    return cachedPython
  }

  /**
   * 索引用的 doc 列表：**始终**从 storage 目录发现全库，再用镜像记录补元数据。
   *
   * 不能"有镜像记录就只返回镜像记录"：同步是逐篇进行的，中途 `state.docs` 只有
   * 前几篇，按它当"全库"会把面板和建索引都缩成 1 篇（2.2.1 实测踩到）。
   */
  function indexDocs() {
    const storage = join(currentSettings().zoteroDataDir || '', 'storage')
    const discovered = discoverStorageDocs(storage)
    const byDocId = new Map(discovered.map(doc => [doc.docId, doc]))
    const byStem = new Map(discovered.map(doc => [doc.pdfStem, doc]))
    for (const [docId, record] of Object.entries(state().docs ?? {})) {
      if (!record?.mainPdf || !existsSync(record.mainPdf)) continue
      const base = byDocId.get(docId) || byStem.get(record.pdfStem || '') || null
      const merged = {
        ...(base ?? {}),
        docId: base?.docId || docId,
        // 条目 key 只用于回写状态与排错；docId 与 docs.jsonl / storage 目录保持同一口径。
        itemKey: record.itemKey ?? '',
        pdfPath: record.mainPdf,
        pdfStem: record.pdfStem || base?.pdfStem || docId,
        title: record.title || base?.title || record.pdfStem || docId,
        author: record.author || base?.author || '',
        year: String(record.year ?? base?.year ?? ''),
        citekey: record.citekey || base?.citekey || '',
        notePath: record.notePath || base?.notePath || '',
      }
      byDocId.set(merged.docId, merged)
    }
    return [...byDocId.values()].sort((a, b) => String(a.pdfPath).localeCompare(String(b.pdfPath)))
  }

  /**
   * 把刚索引完的条目状态写回各自笔记的「索引状态」块。
   * 只改状态块、只碰已镜像的笔记；任何一篇失败都不影响其他篇。
   * @returns {number} 实际更新的笔记数
   */
  function refreshNoteStatuses(records) {
    const list = Array.isArray(records) ? records.filter(record => record && record.docId) : []
    if (!list.length) return 0
    let all = {}
    try {
      all = Object.fromEntries(readDocs(baseDir).map(doc => [doc.docId, doc]))
    } catch {
      all = {}
    }
    const suppTotal = new Map()
    const suppDone = new Map()
    for (const record of Object.values(all)) {
      if (!record || !record.parentDocId) continue
      suppTotal.set(record.parentDocId, (suppTotal.get(record.parentDocId) ?? 0) + 1)
      if (record.fingerprint) suppDone.set(record.parentDocId, (suppDone.get(record.parentDocId) ?? 0) + 1)
    }
    const model = currentSettings().embedModel
    let updated = 0
    for (const record of list) {
      const current = all[record.docId] ?? record
      const notePath = current.notePath || record.notePath
      if (!notePath) continue
      try {
        const section = renderIndexStatus(current, {
          model,
          suppDone: suppDone.get(record.docId) ?? 0,
          suppTotal: suppTotal.get(record.docId) ?? 0,
        })
        if (updateNoteStatus(vaultPath, notePath, section).updated) updated += 1
      } catch (error) {
        logger.warn?.('[library] 写索引状态失败 ' + record.docId + '：' + String(error?.message || error))
      }
    }
    return updated
  }

  /**
   * 建索引。`options.reentrant` 用于 sync 内部续跑索引：外层已占着 'sync'，
   * 这里再占 'index' 但结束时恢复成 'sync' 而不是清空。
   */
  async function runIndex(input = {}, options = {}) {
    const claim = slot.claim('index', { reentrant: options.reentrant === true })
    if (!claim.ok) return { ok: false, error: '已有任务在跑：' + claim.busy, busy: claim.busy }
    const lock = acquireLock(libraryDir)
    if (!lock.ok) {
      slot.release(claim.previous)
      return { ok: false, error: lock.error || '索引锁被占用', busy: slot.busy }
    }
    clearStopSignal()
    beginProgress('index')
    // 用户手动重新触发任务时，先清掉上一次遗留的待确认气泡；真正的决策由本次运行重新给出。
    // 事件驱动的续跑（reentrant）不能悄悄吞掉气泡，否则用户还没回答卡片就消失了。
    if (options.reentrant !== true && pendingDecision()) clearPendingDecision()
    let failure = null
    let stopped = false
    let waiting = false
    try {
      let docs = indexDocs()
      const only = text(input.only).trim()
      if (only) {
        const keys = new Set(only.split(',').map(item => item.trim()).filter(Boolean))
        docs = docs.filter(doc => keys.has(doc.docId))
      }
      if (!docs.length) {
        progress.update({ message: '没有可索引的文献（Zotero 数据目录为空，或 --only 没命中）' })
        return { ok: false, error: '没有可索引的文献（Zotero 数据目录为空，或 --only 没命中）' }
      }
      const exe = await python()
      const summary = await buildIndex({
        docs,
        settings: currentSettings(),
        runtime,
        baseDir,
        pythonExe: exe,
        force: input.force === true,
        // limit 交给 buildIndex 在"待办优先"排序之后截断，而不是先按目录顺序切片。
        limit: Number(input.limit) || 0,
        // 「停止当前任务」：篇边界检查进程内信号；篇内由 python 查 stop.flag。
        shouldStop: () => stopRequested,
        // 用户在额度气泡里选了"是"时，本次任务临时改用 Ollama（内存或落盘的覆盖都算）。
        ocrProviderOverride: currentOcrOverride(),
        // 每篇完成就更新它自己的「索引状态」块，长任务里笔记也能逐篇从
        // "排队中"变成"已索引"，而不是等整轮几小时跑完才一起刷新。
        onDocIndexed: record => {
          const notePath = record?.notePath
          if (!notePath) return
          try {
            const section = renderIndexStatus(record, { model: currentSettings().embedModel })
            updateNoteStatus(vaultPath, notePath, section)
          } catch (error) {
            logger.warn?.('[library] 写索引状态失败 ' + String(record?.docId || '') + '：' + String(error?.message || error))
          }
        },
        onProgress: event => {
          trackProgress(event)
          if (typeof input.onProgress === 'function') input.onProgress(event)
        },
      })
      counters.indexRuns += 1
      stopped = summary.stopped === true
      // MinerU 额度/Token 需要用户决定：停在篇边界等气泡，不记失败、不继续后面的篇。
      if (summary.decision) {
        waiting = true
        const statusUpdated = refreshNoteStatuses(summary.indexedRecords ?? [])
        const decision = setPendingDecision(summary.decision)
        return { ok: true, waiting: true, decision, statusUpdated, ...summary }
      }
      // 主 PDF 之外的补充材料也入库（本阶段已确认要做）。失败只记日志，不拖垮主索引；
      // 当前库里合格补充材料可能为 0，这条链路空跑也应无副作用。
      let supplements = null
      if (!stopped && input.supplementary !== false) {
        try {
          supplements = await buildSupplementaryIndex({
            vault: vaultPath,
            docs,
            settings: currentSettings(),
            runtime,
            baseDir,
            pythonExe: exe,
            shouldStop: () => stopRequested,
          })
        } catch (error) {
          supplements = { ok: false, error: String(error?.message || error) }
          logger.warn?.('[library] 补充材料索引失败：' + String(error?.message || error))
        }
      }
      // 补充材料阶段被停止同样算"任务被停止"，保留 interrupted 供恢复续跑。
      if (!stopped && supplements && supplements.stopped === true) stopped = true
      // 把状态写回笔记：先主条目（带上补充材料统计），再逐篇更新。
      const statusUpdated = refreshNoteStatuses(summary.indexedRecords ?? [])
      if (stopped) {
        progress.update({
          state: 'stopped',
          phase: 'stopped',
          message: '已停止：本轮处理 ' + summary.processed + '/' + summary.queueTotal + ' 篇；点『开始/继续任务』从缓存续跑',
        })
      } else {
        clearInterrupted()
        progress.update({
          state: 'idle',
          phase: 'done',
          message: '完成：处理 ' + summary.processed + ' 篇，失败 ' + summary.failed + ' 篇',
        })
      }
      // 失败时把第一篇失败原因带出去：旧实现只回 ok:false，面板只能显示"未知错误"。
      const failureText = summary.failed > 0
        ? '失败 ' + summary.failed + ' 篇：' + (summary.errors || []).slice(0, 3)
          .map(item => String(item?.docId || '') + ' ' + String(item?.error || '')).join('；')
        : undefined
      return { ...summary, ok: summary.failed === 0, error: failureText, supplements, statusUpdated }
    } catch (error) {
      failure = error
      progress.update({ state: 'idle', phase: 'error', message: String(error?.message || error) })
      throw error
    } finally {
      if (!failure && !stopped && !waiting) progress.update({ state: 'idle' })
      progress.flush()
      releaseLock(libraryDir)
      slot.release(claim.previous)
      clearStopSignal()
      // 临时覆盖只对本次任务有效；用户没在设置里永久改成 Ollama。
      clearOcrOverride()
      // 确认"是"时若本任务正占着锁，等它结束后自动续跑一轮索引。
      // 本次运行若停在等待决策（waiting），绝不能自动续跑：会把刚弹出的气泡清掉。
      if (!waiting && autoResumeIndex && !slot.busy) {
        autoResumeIndex = false
        setTimeout(() => {
          Promise.resolve(runIndex({})).catch(error => {
            logger.warn?.('[library] 本地 OCR 自动续跑失败：' + String(error?.message || error))
          })
        }, 0)
      }
    }
  }

  async function runSync(input = {}) {
    const claim = slot.claim('sync')
    if (!claim.ok) return { ok: false, error: '已有任务在跑：' + claim.busy, busy: claim.busy }
    const reader = createZoteroReader(ctx)
    if (!reader) {
      slot.release(claim.previous)
      return { ok: false, error: MISSING_SERVICE_HINT }
    }
    clearStopSignal()
    let stopped = false
    try {
      const exe = await python()
      const current = state()
      const summary = await syncLibrary({
        reader,
        settings: currentSettings(),
        vault: vaultPath,
        state: current,
        libraryDir,
        pythonExe: exe,
        force: input.force === true,
        dryRun: input.dryRun === true,
        logger,
        shouldStop: () => stopRequested,
        // 笔记里的「索引状态」块要按 docs.jsonl 现值渲染；同步不重嵌，只读清单。
        indexRecords: Object.fromEntries(readDocs(baseDir).map(doc => [doc.docId, doc])),
        writeState: next => updateState(libraryDir, next),
        // 整表写回 docs：条目换主附件时旧键会被清掉，不留影子记录。
        replaceDocs: docs => writeDocsMap(libraryDir, docs),
        // 逐篇增量并入：中途停止也保留已镜像的进度，下次不会重新抽图。
        mergeDocs: docs => updateState(libraryDir, { docs }),
      })
      stopped = summary.stopped === true
      // 镜像成功后先把元数据补进 docs.jsonl：既有向量不用重跑，检索引文立刻
      // 从 `[[PDF 文件名]]` 升级成 `[[笔记]] · p.N · [@citekey]`。
      let backfill = { updated: 0, missing: [] }
      if (input.dryRun !== true) {
        try {
          backfill = backfillDocMetadata(baseDir, mirrorMetadataForBackfill(summary.docs))
        } catch (error) {
          logger.warn?.('[library] 元数据回填失败：' + String(error?.message || error))
        }
      }
      // 镜像变了就顺手把向量化跟上，用户不必记着还要单独点一次索引。
      // 这里必须走 reentrant：外层占着 'sync'，普通 claim 会被自己挡掉。
      // dry_run 只算不改：绝不能因为它顺手启动真实的建索引任务。
      // 有待确认的 MinerU 气泡时不启动：否则事件触发的同步会抢着跑索引，
      // 用户在气泡里点「是」/「否」时被"当前有任务在跑"挡掉，卡片一直消不掉。
      let indexed = null
      const waitingForDecision = Boolean(pendingDecision())
      if (summary.mirrored > 0 && input.index !== false && input.dryRun !== true
        && summary.stopped !== true && !waitingForDecision) {
        try {
          indexed = await runIndex({}, { reentrant: true })
        } catch (error) {
          indexed = { ok: false, error: String(error?.message || error) }
        }
      }
      updateState(libraryDir, {
        lastRunAt: new Date().toISOString(),
        lastRunResult: {
          ok: summary.ok,
          total: summary.total,
          synced: summary.mirrored,
          skipped: summary.unchanged,
          skippedNoPdf: summary.skippedNoPdf,
          failed: summary.failed,
          trashed: summary.trashed,
          stopped: summary.stopped === true,
          backfilled: backfill.updated,
          seconds: summary.seconds,
        },
        ...summary.bib && typeof summary.bib === 'object' ? { bib: summary.bib } : {},
      })
      counters.syncs += 1
      if (!stopped) clearInterrupted()
      return { ok: summary.ok, ...summary, backfill, indexed }
    } finally {
      slot.release(claim.previous)
      clearStopSignal()
      // 用户在气泡里确认"是"时若正有别的任务占锁，这里等锁释放后再续跑索引。
      // 有新的待确认气泡时不能续跑，否则会把它悄悄清掉。
      if (autoResumeIndex && !slot.busy && !pendingDecision()) {
        autoResumeIndex = false
        setTimeout(() => {
          Promise.resolve(runIndex({})).catch(error => {
            logger.warn?.('[library] 本地 OCR 自动续跑失败：' + String(error?.message || error))
          })
        }, 0)
      }
    }
  }

  /**
   * 「开始/继续任务」：先补镜像，再补索引，一次点完。
   *
   * 启动时不再自动补跑（autoSyncOnStart 默认关），所以关机期间新加的文献
   * 不会被事件同步；这个入口负责把它们先镜像进来，再继续建索引。
   * 同步阶段用 index:false，避免 runSync 内部再触发一次索引。
   */
  async function runStart(input = {}) {
    const synced = await runSync({ ...input, index: false })
    if (!synced || synced.ok === false || synced.stopped === true) return synced
    const indexed = await runIndex({})
    return { ...indexed, synced: { total: synced.total, mirrored: synced.mirrored, unchanged: synced.unchanged, skippedNoPdf: synced.skippedNoPdf } }
  }

  /**
   * 点「开始/继续任务」前的轻量检查：是否需要同步、是否还有索引/OCR 待办。
   *
   * 只比较 Zotero 顶层条目总数（一次 listItems limit=1）与上次全量同步的结果，
   * 不扫描 341 条详情；条目被编辑（不是新增/删除）时由文件事件自动同步负责。
   */
  async function startCheck() {
    const current = state()
    const docs = indexDocs()
    const indexed = new Map(readDocs(baseDir).map(doc => [doc.docId, doc]))
    const unindexed = docs.filter(doc => !indexed.has(doc.docId))
    let pendingOcrDocs = 0
    let pendingOcrPages = 0
    for (const record of indexed.values()) {
      const pages = Number(record?.needsOcr) || 0
      if (pages > 0) {
        pendingOcrDocs += 1
        pendingOcrPages += pages
      }
    }
    const knownTotal = Number(current.lastRunResult?.total) || 0
    let liveTotal = knownTotal
    const reader = createZoteroReader(ctx)
    if (reader) {
      try {
        const page = await reader.listItems({ limit: 1 })
        liveTotal = Number(page?.total) || knownTotal
      } catch {
        // 服务暂时不可用：当作需要同步，由同步自己报错。
      }
    }
    const interrupted = current.interrupted && typeof current.interrupted === 'object' ? current.interrupted : null
    // 老记录还没有 collections 字段：说明这条库还没按 Zotero 分类迁移过，
    // 需要先跑一次同步把笔记挪到对应目录（不会重嵌向量）。
    const needsCollectionMigration = Object.values(current.docs ?? {})
      .some(record => record && typeof record === 'object' && !Array.isArray(record.collections))
    const needsSync = !current.lastRunAt || liveTotal !== knownTotal
      || Number(current.pendingEvents) > 0 || needsCollectionMigration
    const needsIndex = unindexed.length > 0 || Boolean(interrupted) || pendingOcrPages > 0
    return {
      needsSync,
      needsIndex,
      unindexed: unindexed.length,
      pendingOcrDocs,
      pendingOcrPages,
      interrupted: Boolean(interrupted),
      liveTotal,
      knownTotal,
      totalDocs: docs.length,
      indexedDocs: docs.length - unindexed.length,
    }
  }

  async function runSearch(input = {}) {
    const exe = await python()
    return searchIndex({
      settings: currentSettings(),
      baseDir,
      query: input.query,
      top: Number(input.top) || 8,
      docId: text(input.docId),
      pythonExe: exe,
    })
  }

  const controller = {
    get settings() {
      return currentSettings()
    },
    vaultPath,
    libraryDir,
    baseDir,
    runtime,
    counters,
    state,
    python,
    indexDocs,
    runIndex,
    runSync,
    runStart,
    startCheck,
    runSearch,
    retainSearch,
    retainedSearch,
    get busy() {
      return slot.busy
    },
    /** 当前/上次进度（面板与 lit_status 共用；优先内存里的最新值）。 */
    progress() {
      return progress.current() ?? readProgress(libraryDir)
    },
    isPaused: () => state().paused === true,
    /**
     * 暂停 = 只停"由 Zotero 变更触发的自动同步"：watcher 抑制事件、恢复时补跑。
     * 不中断正在跑的 OCR/向量化；要停当前任务用 stop()。
     */
    pause() {
      const next = updateState(libraryDir, { paused: true, pausedAt: new Date().toISOString() })
      return next
    },
    /** 恢复自动同步；被打断的建索引由调用方（面板/工具）按 state.interrupted 续跑。 */
    resume() {
      const next = updateState(libraryDir, { paused: false, pausedAt: null, pendingEvents: 0 })
      return next
    },
    /** 停止当前任务（篇内由 python 逐页/逐批检查 stop.flag，进度缓存保留）。 */
    stop() {
      return requestStop()
    },
    /** 当前待确认的 MinerU 决策（面板气泡用；持久化在 library-state.json）。 */
    pendingDecision() {
      return pendingDecision()
    },
    /** 面板/工具回答 MinerU 决策：true=本次任务改用 Ollama；false=停止并暂停同步。 */
    respondToMineruDecision(useLocalOcr) {
      return respondToMineruDecision(useLocalOcr)
    },
    /** MinerU 后端/Token/今日额度视图。 */
    mineruStatus() {
      return mineruStatus()
    },
    /** 测试 MinerU Token（提交官方 1 页演示 PDF，消耗 1 页额度）。 */
    testMineruToken() {
      return testMineruToken()
    },
    /** 事件入口：暂停时只累计次数，否则跑一次增量同步。 */
    async onEvent(event) {
      counters.events += 1
      const current = state()
      if (current.paused) {
        updateState(libraryDir, { pendingEvents: (Number(current.pendingEvents) || 0) + 1, lastEventAt: event?.at ?? new Date().toISOString() })
        return { ok: true, suppressed: true }
      }
      // 等用户回答 MinerU 气泡时不再起新任务：正在跑的任务/新任务会占住 busy，
      // 让气泡里的「是」/「否」被 "当前有任务在跑" 挡掉，卡片怎么也点不掉。
      if (pendingDecision()) {
        updateState(libraryDir, {
          pendingEvents: (Number(current.pendingEvents) || 0) + 1,
          lastEventAt: event?.at ?? new Date().toISOString(),
        })
        return { ok: true, suppressed: true, reason: 'waiting-decision' }
      }
      updateState(libraryDir, { lastEventAt: event?.at ?? new Date().toISOString() })
      return runSync({})
    },
    async doctor() {
      const exe = await python().catch(() => '')
      return doctorReport({ settings: { ...currentSettings(), pythonExe: exe }, runtime, baseDir })
    },
  }
  return controller
}

/** 阶段名的中文说法（面板与状态文本共用）。 */
export function phaseLabel(phase) {
  const table = {
    start: '开始',
    fingerprint: '计算指纹',
    extract: '扫描页面',
    'extract:doc': '扫描页面',
    'extract:page': 'OCR 逐页',
    'extract:reuse': '复用页面缓存',
    chunk: '分块',
    embed: '向量化',
    'embed:chunk': '向量化',
    supplement: '补充材料',
    'mineru:plan': 'MinerU 规划页段',
    'mineru:upload': 'MinerU 上传',
    'mineru:wait': 'MinerU 解析等待',
    'mineru:collect': 'MinerU 收集结果',
    'mineru:merge': 'MinerU 合并页码',
    'mineru:decision': '等待确认',
    'mineru:upload:request': 'MinerU 申请上传',
    skip: '跳过（无变化）',
    done: '已完成',
    stopped: '已停止',
    'extract:progress': '扫描页面',
    error: '出错',
  }
  return table[String(phase ?? '')] ?? String(phase ?? '')
}

/**
 * 把 progress.json 压成一句人话：
 * `正在处理：无线电电子学计量（KCFYG7KU） 第 2/32 篇，第 55/972 页，OCR 逐页`
 * 没有进度时退回 `空闲` / `当前任务：index`。
 */
export function describeProgress(progress, busy = null) {
  const p = progress && typeof progress === 'object' ? progress : null
  if (!p || !p.docId) return busy ? '当前任务：' + busy : '空闲'
  const head = [String(p.title || ''), String(p.docId)].filter(Boolean).join('（') + (p.title ? '）' : '')
  const queue = Number(p.queueTotal) > 0
    ? ' 待办第 ' + (Number(p.queueIndex) || 0) + '/' + p.queueTotal + ' 篇'
    : (Number(p.docIndex) > 0 ? ' 第 ' + p.docIndex + '/' + (Number(p.docTotal) || '?') + ' 篇' : '')
  const pages = p.pages && typeof p.pages === 'object' ? p.pages : {}
  const page = Number(pages.done) > 0 && Number(pages.total) > 0 ? '，第 ' + pages.done + '/' + pages.total + ' 页' : ''
  const phase = p.phase === 'done' || p.phase === 'stopped' ? '' : phaseLabel(p.phase)
  const prefix = p.state === 'running'
    ? '正在处理'
    : p.state === 'waiting-user' ? '等待确认'
      : p.state === 'stopped' ? '已停止（可续跑）' : p.state === 'paused' ? '已暂停' : p.phase === 'error' ? '上次失败' : p.phase === 'done' ? '上次完成' : '上次停在'
  return prefix + '：' + head + queue + page + (phase ? '，' + phase : '')
}

/** 组装给人看的摘要文本（工具输出与 `/obsidian` 共用）。 */
export function formatStatus(controller) {
  const current = controller.state()
  const docs = readDocs(controller.baseDir)
  const indexes = listIndexes(controller.baseDir)
  const indexed = docs.filter(doc => doc.fingerprint).length
  const stats = ocrSummary(controller.libraryDir, docs)
  const progress = typeof controller.progress === 'function' ? controller.progress() : null
  let totalDocs = indexed
  try {
    const found = typeof controller.indexDocs === 'function' ? controller.indexDocs() : []
    if (Array.isArray(found)) totalDocs = found.length
  } catch {
    // 发现失败时退化为"已索引数"，不阻断状态输出
  }
  const pendingOcrDocs = stats.pendingDocs
  const notIndexed = Math.max(0, totalDocs - indexed)
  const remaining = notIndexed + pendingOcrDocs
  let mirrorDocs = 0
  try {
    mirrorDocs = Object.values(current.docs ?? {}).filter(record => record && (record.mainPdf || record.hasPdf !== false)).length
  } catch {
    mirrorDocs = 0
  }
  let mineruLine = ''
  try {
    const mineru = typeof controller.mineruStatus === 'function' ? controller.mineruStatus() : null
    if (mineru) {
      mineruLine = 'MinerU：后端 ' + String(mineru.provider || '') + ' · Token ' + (mineru.tokenSet ? '已配置' : '未配置')
        + (mineru.tokenExpiresAt ? '（' + String(mineru.tokenExpiresAt).slice(0, 10) + ' 到期）' : '')
        + ' · 今日 ' + mineru.pagesToday + '/' + mineru.dailyPageLimit + ' 页，剩余 ' + mineru.remainingPages + ' 页'
        + (mineru.waiting ? ' · **等待确认：是否改用 Ollama**' : '')
    }
  } catch {
    mineruLine = ''
  }
  const rows = [
    '状态：' + describeState(current),
    '库：' + controller.vaultPath,
    'Zotero：' + (controller.settings.zoteroDataDir || '未发现'),
    '向量目录：' + controller.baseDir,
    '模型：OCR ' + controller.settings.ocrModel + ' · 嵌入 ' + controller.settings.embedModel,
    mineruLine,
    '索引：' + (indexes.length
      ? indexes.map(item => item.name + '（' + item.count + ' 块，' + Math.round(item.bytes / 1048576) + ' MB）').join('；')
      : '尚未建立'),
    '队列：全库 ' + totalDocs + ' 篇，已索引 ' + indexed + ' 篇，待处理 ' + remaining + ' 篇'
      + '（未索引 ' + notIndexed + ' + 待 OCR ' + pendingOcrDocs + '）；待 OCR ' + stats.pendingPages + ' 页'
      + '（已处理 ' + stats.donePages + ' 页）',
    '镜像：02Literature 已镜像 ' + mirrorDocs + ' 篇' + (remaining > mirrorDocs ? '，还差 ' + (remaining - mirrorDocs) + ' 篇待镜像' : ''),
    '引用库：' + (() => {
      const bib = current.bib && typeof current.bib === 'object' ? current.bib : null
      if (!bib) return '尚未导出（同步时自动生成 03Reference/library.bib）'
      if (bib.ok === false) return '导出失败：' + String(bib.error || bib.skipped || '未知原因')
      const count = Number(bib.entries) > 0 ? Number(bib.entries) + ' 条' : '无条目'
      const at = bib.updatedAt ? '，更新于 ' + String(bib.updatedAt) : ''
      const missing = Number(bib.missingCites) > 0 ? '，' + Number(bib.missingCites) + ' 条 citekey 未匹配' : ''
      const noKey = Number(bib.notesWithoutCitekey) > 0
        ? '，' + Number(bib.notesWithoutCitekey) + ' 篇笔记无 citekey（装 Better BibTeX 后重建）'
        : ''
      return '03Reference/library.bib · ' + count + at + missing + noKey
    })(),
    '当前：' + describeProgress(progress, controller.busy),
    '触发：文件事件驱动' + (controller.settings.autoSyncOnStart ? '，加载时补跑一次' : '，加载时不补跑') + '；累计事件 ' + controller.counters.events + ' 次',
  ]
  if (current.interrupted && typeof current.interrupted === 'object') {
    rows.push('被打断的任务：' + String(current.interrupted.action || '') + '（恢复自动同步时会自动续跑，或用『开始/继续任务』）')
  }
  if (stats.failedPages > 0 || stats.givenUpPages > 0) {
    rows.push('OCR 失败页：最近一轮 ' + stats.failedPages + ' 页待重试，另有 ' + stats.givenUpPages + ' 页已放弃（连续 3 次失败）')
  }
  if (current.pendingEvents) rows.push('暂停期间累计变更：' + current.pendingEvents + ' 次')
  return rows.join('\n')
}

function makeTool(definition) {
  return {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters ?? { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: text(value) }] },
    async execute(args) {
      try {
        return await definition.execute(args ?? {})
      } catch (error) {
        return '失败：' + String(error?.message || error)
      }
    },
  }
}

/**
 * `lit_search` 的结构化输出值：模型看到的是 render 出来的文本，客户端卡片读
 * presentationMeta；两者同源，不会出现"卡片和文本对不上"。
 * 所有字段都做数值/字符串收敛：工具输出要过 JSON Schema 校验，不能出现 null。
 */
export function litSearchValue(result, searchId) {
  const hits = Array.isArray(result?.hits) ? result.hits : []
  return {
    searchId: String(searchId ?? ''),
    query: String(result?.query ?? ''),
    took: Number(result?.took) || 0,
    count: Number(result?.count) || 0,
    model: String(result?.model ?? ''),
    dim: Number(result?.dim) || 0,
    error: result?.ok === false ? String(result?.error || '未知原因') : '',
    hits: hits.map(hit => ({
      rank: Number(hit?.rank) || 0,
      score: Number(hit?.score) || 0,
      docId: String(hit?.docId ?? ''),
      notePath: String(hit?.notePath ?? ''),
      page: Number(hit?.page) || 0,
      heading: String(hit?.heading ?? ''),
      title: String(hit?.title ?? ''),
      citekey: String(hit?.citekey ?? ''),
      citation: String(hit?.citation ?? ''),
      text: String(hit?.text ?? '').replace(/\s+/g, ' ').slice(0, 320),
    })),
  }
}

/** 模型可见文本：与旧版 lit_search 逐字一致（rank / citation / 章节 / 320 字正文）。 */
export function litSearchText(value) {
  const source = value && typeof value === 'object' ? value : {}
  if (source.error) return '检索失败：' + source.error
  const hits = Array.isArray(source.hits) ? source.hits : []
  if (hits.length === 0) return '没有命中。索引 ' + (Number(source.count) || 0) + ' 块，可换关键词再试。'
  const rows = hits.map(hit => [
    hit.rank + '. ' + hit.citation,
    hit.heading ? '   章节：' + hit.heading : '',
    '   ' + hit.text,
  ].filter(Boolean).join('\n'))
  return '命中 ' + hits.length + ' 条（索引 ' + (Number(source.count) || 0) + ' 块，耗时 ' + source.took + 's）：\n\n' + rows.join('\n\n')
}

/** 工具展示 meta：客户端卡片/侧边栏用；摘录截到 240 字，控制日志体积。 */
export function litSearchMeta(value) {
  const source = value && typeof value === 'object' ? value : {}
  return {
    searchId: String(source.searchId ?? ''),
    query: String(source.query ?? ''),
    took: Number(source.took) || 0,
    count: Number(source.count) || 0,
    hits: (Array.isArray(source.hits) ? source.hits : []).map(hit => ({
      rank: Number(hit?.rank) || 0,
      docId: String(hit?.docId ?? ''),
      notePath: String(hit?.notePath ?? ''),
      page: Number(hit?.page) || 0,
      heading: String(hit?.heading ?? ''),
      title: String(hit?.title ?? ''),
      citekey: String(hit?.citekey ?? ''),
      citation: String(hit?.citation ?? ''),
      snippet: String(hit?.text ?? '').slice(0, 240),
    })),
  }
}

/** `lit_search` 的结构化工具定义（output.presentationMeta 驱动聊天引用卡片）。 */
export function makeLitSearchTool(controller) {
  const description = '在本地文献向量库里检索，返回可直接引用的片段（含笔记链接、页码、citekey）。用于回答"我库里哪篇讲了…"这类问题，绝不编造引文。'
  const parameters = {
    type: 'object',
    properties: {
      query: { type: 'string', description: '检索问题或关键词，中英文均可。' },
      top: { type: 'number', description: '返回条数，默认 8。' },
      doc_id: { type: 'string', description: '限定只在这篇文献内检索（Zotero 附件 key）。' },
    },
    required: ['query'],
  }
  const hitSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['rank', 'score', 'docId', 'notePath', 'page', 'heading', 'title', 'citekey', 'citation', 'text'],
    properties: {
      rank: { type: 'number' },
      score: { type: 'number' },
      docId: { type: 'string' },
      notePath: { type: 'string' },
      page: { type: 'number' },
      heading: { type: 'string' },
      title: { type: 'string' },
      citekey: { type: 'string' },
      citation: { type: 'string' },
      text: { type: 'string' },
    },
  }
  return {
    name: 'lit_search',
    description,
    parameters,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['searchId', 'query', 'took', 'count', 'error', 'hits'],
        properties: {
          searchId: { type: 'string' },
          query: { type: 'string' },
          took: { type: 'number' },
          count: { type: 'number' },
          model: { type: 'string' },
          dim: { type: 'number' },
          error: { type: 'string' },
          hits: { type: 'array', items: hitSchema },
        },
      },
      render: (_args, value) => [{ type: 'text', text: litSearchText(value) }],
      presentationMeta: (_args, value) => litSearchMeta(value),
    },
    async execute(args) {
      const input = args && typeof args === 'object' ? args : {}
      let result
      try {
        result = await controller.runSearch({ query: input.query, top: input.top, docId: input.doc_id })
      } catch (error) {
        result = { ok: false, error: String(error?.message || error) }
      }
      const searchId = result?.ok ? (controller.retainSearch?.(result) || '') : ''
      return litSearchValue(result, searchId)
    },
  }
}

/**
 * 注册 `lit_search`：优先结构化（带 presentationMeta → 聊天引用卡片）；
 * 老 DSH 不支持 presentationMeta 时退回字符串工具，保证检索永远可用。
 */
function registerLitSearchTool(controller, tools) {
  try {
    return tools.register(makeLitSearchTool(controller))
  } catch {
    return tools.register(makeTool({
      name: 'lit_search',
      description: makeLitSearchTool(controller).description,
      parameters: makeLitSearchTool(controller).parameters,
      async execute(args) {
        const input = args && typeof args === 'object' ? args : {}
        let result
        try {
          result = await controller.runSearch({ query: input.query, top: input.top, docId: input.doc_id })
        } catch (error) {
          result = { ok: false, error: String(error?.message || error) }
        }
        const searchId = result?.ok ? (controller.retainSearch?.(result) || '') : ''
        return litSearchText(litSearchValue(result, searchId))
      },
    }))
  }
}

/** 同步结果里的 BibTeX 摘要文案（/obsidian sync、lit_sync、状态里共用）。 */
export function describeBibSummary(bib) {
  if (!bib || typeof bib !== 'object') return ''
  if (bib.disabled) return 'BibTeX 已关闭'
  if (bib.skipped === 'dry-run') return 'BibTeX 待导出（dry-run，未写盘）'
  if (bib.skipped === 'stopped') return 'BibTeX 本轮跳过（任务被停止）'
  if (bib.ok === false) return 'BibTeX 失败：' + (bib.error || bib.skipped || '未知原因')
  const size = bib.entries ? Number(bib.entries) + ' 条' : '—'
  const missing = Number(bib.missingCites) > 0 ? '，' + Number(bib.missingCites) + ' 条 citekey 未匹配' : ''
  const noKey = Number(bib.notesWithoutCitekey) > 0
    ? '，' + Number(bib.notesWithoutCitekey) + ' 篇笔记无 citekey（装 Better BibTeX 后重建）'
    : ''
  if (bib.skipped === 'unchanged') return 'BibTeX 无变化（' + size + noKey + '）'
  return 'BibTeX 已更新（' + size + missing + noKey + '）'
}

/** 注册 `lit_*` 工具与 `/obsidian` 命令，返回统一清理函数。 */
export function registerLibrary(controller, ctx) {
  const disposers = []
  const tools = ctx?.tools
  const push = disposer => {
    if (typeof disposer === 'function') disposers.push(disposer)
  }

  if (tools && typeof tools.register === 'function') {
    push(registerLitSearchTool(controller, tools))

    push(tools.register(makeTool({
      name: 'lit_index',
      description: '把文献 PDF 解析成文本并写入本地向量索引（04Embedded-vector）。增量：已索引且 PDF 未变的会跳过。可指定只处理某几篇。',
      parameters: {
        type: 'object',
        properties: {
          only: { type: 'string', description: '只处理这些 Zotero 附件 key，逗号分隔。' },
          limit: { type: 'number', description: '最多处理多少篇。' },
          force: { type: 'boolean', description: '忽略缓存强制重跑（换模型/改分块规则后用）。' },
        },
      },
      async execute(args) {
        const result = await controller.runIndex({ only: args.only, limit: args.limit, force: args.force })
        if (result?.waiting) {
          const decision = result.decision || {}
          return 'MinerU 需要确认：' + String(decision.message || '额度或 Token 不足')
            + '\n请在「Obsidian 文献库」面板的确认气泡里选“是（改用本地 Ollama）”或“否（停止并暂停同步）”。'
        }
        if (!result?.ok && result?.error) return '索引失败：' + result.error
        return bullet([
          '处理 ' + result.processed + ' 篇，跳过 ' + result.skipped + ' 篇，失败 ' + result.failed + ' 篇',
          '新增/更新 ' + result.chunks + ' 块，覆盖 ' + result.pages + ' 页（其中 OCR ' + result.ocrPages + ' 页）',
          '耗时 ' + result.seconds + ' 秒',
          result.errors?.length ? '失败明细：' + result.errors.slice(0, 5).map(item => item.docId + ' ' + item.error).join('；') : '',
        ])
      },
    })))

    push(tools.register(makeTool({
      name: 'lit_sync',
      description: '按 Zotero 当前状态刷新 Obsidian 文献镜像（主笔记、图片、补充材料），并把变更的文献重新向量化。删除只移动到 .trash。',
      parameters: {
        type: 'object',
        properties: {
          force: { type: 'boolean', description: '强制重抽图片与补充材料。' },
          dry_run: { type: 'boolean', description: '只算不改文件。' },
        },
      },
      async execute(args) {
        const result = await controller.runSync({ force: args.force, dryRun: args.dry_run })
        if (!result?.ok && result?.error) return '同步失败：' + result.error
        return bullet([
          '扫描 ' + result.total + ' 条，写入/更新 ' + result.mirrored + ' 条，未变 ' + result.unchanged + ' 条，跳过 ' + result.skipped + ' 条，失败 ' + result.failed + ' 条',
          '移入 .trash 的文件 ' + result.trashed + ' 个',
          describeBibSummary(result.bib),
          result.indexed ? '随后索引：处理 ' + result.indexed.processed + ' 篇 / 新增 ' + result.indexed.chunks + ' 块' : '未触发索引',
          result.errors?.length ? '失败明细：' + result.errors.slice(0, 5).map(item => item.docId + ' ' + item.error).join('；') : '',
        ])
      },
    })))

    push(tools.register(makeTool({
      name: 'lit_pause',
      description: '暂停由 Zotero 变更触发的自动同步（不中断正在跑的 OCR/向量化；要停当前任务用 lit_stop）。暂停期间的变更只累计计数，不改动知识库。',
      parameters: { type: 'object', properties: {} },
      async execute() {
        const next = controller.pause()
        return '已暂停自动同步。' + describeState(next) + '。恢复用 lit_resume。'
      },
    })))

    push(tools.register(makeTool({
      name: 'lit_resume',
      description: '恢复自动同步；若上次被打断的是建索引会自动续跑，否则只补同步积压的变更。',
      parameters: {
        type: 'object',
        properties: { sync_now: { type: 'boolean', description: '是否立刻同步一次，默认是。' } },
      },
      async execute(args) {
        const before = controller.state()
        const pending = Number(before.pendingEvents) || 0
        const interrupted = before.interrupted && typeof before.interrupted === 'object' ? before.interrupted : null
        controller.resume()
        if (args.sync_now === false) return '已恢复自动同步。暂停期间累计 ' + pending + ' 次变更。'
        if (pending > 0) {
          const result = await controller.runSync({})
          if (!result?.ok && result?.error) return '已恢复，但补跑同步失败：' + result.error
          return '已恢复，补跑完成：写入/更新 ' + result.mirrored + ' 条，失败 ' + result.failed + ' 条。'
        }
        if (interrupted?.action === 'index') {
          if (controller.busy) return '已恢复自动同步；当前有任务在跑，稍后点『开始/继续任务』。'
          const result = await controller.runIndex({})
          if (result?.stopped) return '已恢复，续跑再次被停止：处理 ' + result.processed + '/' + result.queueTotal + ' 篇。'
          if (!result?.ok && result?.error) return '已恢复，但续跑建索引失败：' + result.error
          return '已恢复，续跑建索引完成：处理 ' + result.processed + ' 篇，新增 ' + result.chunks + ' 块。'
        }
        return '已恢复自动同步。暂停期间累计 ' + pending + ' 次变更。'
      },
    })))

    push(tools.register(makeTool({
      name: 'lit_stop',
      description: '停止当前正在跑的同步/建索引任务（逐页/逐批在边界停下，已完成的 OCR 缓存与进度保留，随时可续跑）。这是停止任务，不是暂停自动同步。',
      parameters: { type: 'object', properties: {} },
      async execute() {
        const result = controller.stop()
        if (result?.stopped === false) return '当前没有任务在跑。'
        return '正在停止当前任务（' + String(result?.busy ?? '') + '）：当前页/当前批完成后结束，已完成进度已缓存；点『开始/继续任务』或 lit_index 可续跑。'
      },
    })))

    push(tools.register(makeTool({
      name: 'lit_models',
      description: '列出本机 Ollama 上可用的模型，并区分为视觉模型（可用于 PDF/公式识别）与嵌入模型（可用于向量化），供配置卡选择。',
      parameters: { type: 'object', properties: {} },
      async execute() {
        const models = await listModels(controller.settings)
        return bullet([
          '视觉模型（ocrModel 可选）：' + (models.vision.map(item => item.name).join('、') || '无'),
          '嵌入模型（embedModel 可选）：' + (models.embedding.map(item => item.name + (item.embeddingLength ? '（' + item.embeddingLength + ' 维）' : '')).join('、') || '无'),
          '当前配置：OCR ' + controller.settings.ocrModel + ' · 嵌入 ' + controller.settings.embedModel,
          '换嵌入模型会新建 04Embedded-vector/<模型>-<维度>/ 目录，旧索引保留可回退。',
        ])
      },
    })))

    push(tools.register(makeTool({
      name: 'lit_doctor',
      description: '自检：python 解释器、Ollama 服务与模型、MinerU Token/额度、向量索引、运行期目录、版面模型权重。缺什么会明确报出来。',
      parameters: { type: 'object', properties: {} },
      async execute() {
        const checks = await controller.doctor()
        let mineruLine = ''
        try {
          const mineru = controller.mineruStatus()
          mineruLine = (mineru.tokenSet || mineru.enabled ? '✅' : '⚠️') + ' MinerU：后端 ' + String(mineru.provider || '') + ' · Token ' + (mineru.tokenSet ? '已配置' : '未配置')
            + (mineru.tokenExpiresAt ? '（' + String(mineru.tokenExpiresAt).slice(0, 10) + ' 到期）' : '')
            + ' · 今日 ' + mineru.pagesToday + '/' + mineru.dailyPageLimit + ' 页，剩余 ' + mineru.remainingPages + ' 页'
        } catch {
          mineruLine = '⚠️ MinerU：状态读取失败'
        }
        const rows = [
          (checks.python.ok ? '✅' : '❌') + ' python：' + (checks.python.pythonExe || '未找到') + (checks.python.error ? '（' + checks.python.error + '）' : ''),
          (checks.ollama.ok ? '✅' : '❌') + ' Ollama：' + checks.ollama.baseUrl + ' · 视觉 ' + (checks.ollama.vision.join('、') || '无') + ' · 嵌入 ' + (checks.ollama.embedding.join('、') || '无') + (checks.ollama.error ? '（' + checks.ollama.error + '）' : ''),
          mineruLine,
          (checks.index.ok ? '✅' : '⚠️') + ' 索引：' + (checks.index.dirs.length ? checks.index.dirs.map(item => item.name + '=' + item.count + '块').join('、') : checks.index.error || '无'),
          (checks.runtime.ok ? '✅' : '❌') + ' 运行期目录：' + checks.runtime.dir,
          (checks.layoutModel.ok ? '✅' : '⚠️') + ' 版面模型：' + (checks.layoutModel.path || '未配置（扫描页图片检测会退化）') + (checks.layoutModel.error ? '（' + checks.layoutModel.error + '）' : ''),
        ]
        return rows.join('\n')
      },
    })))

    push(tools.register(makeTool({
      name: 'lit_status',
      description: '查看文献子系统状态：是否暂停、索引规模、待 OCR 页数、模型与触发方式。',
      parameters: { type: 'object', properties: {} },
      async execute() {
        return formatStatus(controller)
      },
    })))
  }

  const commands = typeof ctx?.get === 'function' ? safeGet(ctx, 'commands') : null
  if (commands && typeof commands.register === 'function') {
    try {
      push(commands.register({
        name: 'obsidian',
        description: 'Obsidian 文献库：/obsidian status|sync|index|search <词>|models|doctor|pause|resume|stop；直接输入问题会交给模型基于本地库回答',
        input: { hint: 'status | sync | index | search <关键词> | models | doctor | pause | resume | stop（或直接输入问题）' },
        async handler(invocation) {
          try {
            if (invocation?.signal?.aborted) return { kind: 'error', text: '已取消' }
            const raw = String(invocation?.rawInput ?? '').trim()
            const [sub, ...rest] = raw.split(/\s+/)
            return await runSubcommand(controller, String(sub ?? '').toLowerCase(), rest.join(' '), raw, invocation)
          } catch (error) {
            return { kind: 'error', text: String(error?.message || error) }
          }
        },
      }))
    } catch (error) {
      if (typeof console?.warn === 'function') console.warn('[library] /obsidian 命令注册失败：' + String(error?.message || error))
    }
  }

  return () => {
    for (const disposer of disposers.splice(0)) {
      try {
        disposer()
      } catch {
        // 卸载失败不该影响其他清理
      }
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
 * 把 `/obsidian <自由问题>` 拆成两条消息：问答协议（注入上下文）+ 用户原话。
 *
 * 命令处理器的返回值只是「直接面向用户的命令结果」，**不会**成为模型消息；
 * 所以 `/obsidian <问题>` 必须由命令自己把问题投递给接收命令的 agent
 * （`agent.steer(...)`），模型才会看到并回答。
 *
 * 协议不能拼进用户原话里：那样界面上看起来就像用户自己的提示词被改写了。
 * 协议改用非 `user` 来源的 user 消息（`source.kind: 'obsidian-library-qa'`），
 * 客户端把它渲染成可折叠的「注入上下文」行（与 DSH 自己的 agent-instructions /
 * plan-mode 通知同一机制）；用户原话原样、单独作为 `source.kind: 'user'` 消息。
 *
 * @returns {{id:string, role:'user', content:Array<{type:'text', text:string}>, source:{kind:string}}}
 */
export function obsidianProtocolMessage() {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{
      type: 'text',
      // 原 /obsidian-qa 技能里的问答协议：文献库问答已统一到 `/obsidian <问题>`
      // 一条命令，不再单独维护一个同名技能。
      text: [
        '以下为 /obsidian 文献库问答协议（系统注入的上下文，不是用户提问；用户的问题在紧随其后的消息里）。',
        '',
        '做法：',
        '1. 先 lit_search(用用户原话, top=8)；不理想最多换 3 个角度（英文术语、同义词、论文里的常见表述），每次检索约 5–15 秒，不要连刷。',
        '2. 命中够用就停；需要更多上下文可 read 命中的笔记，或 lit_search(doc_id=<附件key>, query=...)。',
        '3. 只有怀疑索引覆盖有问题（主题明明有文献却零命中、或检索报错）时才调 lit_status。',
        '',
        '回答要求：',
        '- 结论先行（2–5 行），再用「- 结论 —— “原文摘录”（[[笔记]] p.N [@citekey]）」列证据，每条摘录不超过 2 句；citation 缺 citekey 就只写笔记与页码。',
        '- 没检索到就写“库里没找到”，并列试过的关键词；绝不编造页码、引文、作者、年份。',
        '- 不要为回答问题触发 lit_index / lit_sync / lit_resume 这类重活，除非用户明确要求。',
        '- 用用户的语言回答；默认 250–500 字，用户要综述/对比表再展开。',
      ].join('\n'),
    }],
    // 非 user 来源 → 客户端渲染成可折叠的「注入上下文」行，不冒充用户原话。
    source: { kind: 'obsidian-library-qa' },
  }
}

/**
 * 用户原话：原样投递，不做任何改写（界面上显示的就是用户输入的那句话）。
 *
 * @param {string} question 用户在 `/obsidian ` 后面输入的问题
 * @returns {{id:string, role:'user', content:Array<{type:'text', text:string}>, source:{kind:'user'}}}
 */
export function obsidianQuestionMessage(question) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(question ?? '').trim() }],
    source: { kind: 'user' },
  }
}

async function runSubcommand(controller, sub, arg, raw = '', invocation = null) {
  const ok = message => ({ kind: 'success', text: message })
  const doSearch = async query => {
    const result = await controller.runSearch({ query, top: 8 })
    if (!result?.ok) return { kind: 'error', text: '检索失败：' + (result?.error || '') }
    return ok(result.hits.map(hit => hit.citation + '\n' + String(hit.text).replace(/\s+/g, ' ').slice(0, 200)).join('\n\n') || '没有命中')
  }
  switch (sub) {
    case '':
    case 'status':
      return ok(formatStatus(controller))
    case 'models': {
      const models = await listModels(controller.settings)
      return ok('视觉：' + (models.vision.map(item => item.name).join('、') || '无') + '\n嵌入：' + (models.embedding.map(item => item.name).join('、') || '无'))
    }
    case 'doctor': {
      const checks = await controller.doctor()
      return ok(JSON.stringify(checks, null, 2))
    }
    case 'pause':
      return ok(describeState(controller.pause()))
    case 'stop': {
      const result = controller.stop()
      return ok(result?.stopped === false
        ? '当前没有任务在跑'
        : '正在停止当前任务（' + String(result?.busy ?? '') + '）：当前页/当前批完成后结束，已完成进度已缓存')
    }
    case 'resume': {
      const before = controller.state()
      const interrupted = before.interrupted && typeof before.interrupted === 'object' ? before.interrupted : null
      controller.resume()
      if (Number(before.pendingEvents) > 0) {
        const result = await controller.runSync({})
        return ok(result?.ok === false ? '已恢复，同步失败：' + (result.error || '') : '已恢复并同步：更新 ' + (result.mirrored ?? 0) + ' 条')
      }
      if (interrupted?.action === 'index') {
        const result = await controller.runIndex({})
        return ok(result?.ok === false && result.error
          ? '已恢复，续跑失败：' + result.error
          : '已恢复，续跑：处理 ' + result.processed + ' 篇，新增 ' + result.chunks + ' 块')
      }
      return ok('已恢复自动同步')
    }
    case 'sync': {
      const result = await controller.runSync({ force: arg.includes('force') })
      if (result?.ok === false) return ok('同步失败：' + (result.error || ''))
      const bib = describeBibSummary(result.bib)
      return ok('同步完成：写入/更新 ' + result.mirrored + ' 条，失败 ' + result.failed + ' 条' + (bib ? '；' + bib : ''))
    }
    case 'index': {
      const result = await controller.runIndex({ force: arg.includes('force') })
      if (result?.waiting) {
        return ok('MinerU 需要确认：' + String(result.decision?.message || '额度或 Token 不足')
          + '\n请在「Obsidian 文献库」面板的确认气泡里选择继续方式。')
      }
      return ok(result?.ok === false && result.error ? '索引失败：' + result.error : '索引：处理 ' + result.processed + ' 篇，失败 ' + result.failed + ' 篇，新增 ' + result.chunks + ' 块')
    }
    case 'search': {
      if (!arg.trim()) return { kind: 'error', text: '用法：/obsidian search <关键词>' }
      return doSearch(arg)
    }
    default: {
      // 没写子命令、直接输入问题：交给模型基于本地库回答。
      // 这里不能只做本地检索：命令结果不进模型上下文，用户会感觉「没人回答」。
      if (!raw) return { kind: 'error', text: '用法：/obsidian status|sync|index|search <关键词>|models|doctor|pause|resume|stop，或 /obsidian <问题>' }
      const agent = invocation && typeof invocation === 'object' ? invocation.agent : null
      if (!agent || typeof agent.steer !== 'function') {
        return {
          kind: 'error',
          text: '当前会话无法把问题转交模型（缺少 agent 上下文）：请直接在聊天里提问，或用 /obsidian search <关键词> 做本地检索。',
        }
      }
      try {
        // 协议走「注入上下文」消息（客户端渲染成可折叠的 context 行）；
        // 用户原话原样单独作为 user 消息投递，界面上不会被改写。
        const protocol = obsidianProtocolMessage()
        if (typeof agent.inject === 'function') agent.inject(protocol)
        else agent.steer(protocol)
        agent.steer(obsidianQuestionMessage(raw))
      } catch (error) {
        return { kind: 'error', text: '问题转交模型失败：' + String(error?.message || error) }
      }
      return ok('已把问题交给模型，正在基于本地文献库回答。')
    }
  }
}

/**
 * 装配事件驱动的同步：监听 Zotero 数据目录 → 防抖 → 控制器。
 * 不创建任何周期定时器；`autoSyncOnStart` 只在加载时补跑一次。
 */
export function startLibraryWatcher(controller, ctx) {
  const settings = controller.settings
  const dataDir = settings.zoteroDataDir
  const disposers = []
  if (!dataDir || !existsSync(dataDir)) {
    return { stop() {}, stats: () => ({ triggers: 0, fired: 0, suppressed: 0, errors: 0 }), disabled: true }
  }
  const watcher = watchZotero({
    dataDir,
    debounceMs: Number(settings.debounceMs) || 5000,
    isPaused: () => controller.isPaused(),
    onEvent: event => controller.onEvent(event),
    logger: ctx?.logger ?? console,
  })
  disposers.push(() => watcher.stop())
  if (settings.autoSyncOnStart && !controller.isPaused()) {
    // 补跑一次就够：之后的变更全部由文件事件驱动。
    Promise.resolve()
      .then(() => controller.onEvent({ at: new Date().toISOString(), source: 'startup' }))
      .catch(error => (ctx?.logger ?? console).warn?.('[library] 启动补跑失败：' + String(error?.message || error)))
  }
  return {
    stop() {
      for (const disposer of disposers.splice(0)) {
        try {
          disposer()
        } catch {
          // 忽略
        }
      }
    },
    stats: () => watcher.stats(),
    disabled: false,
  }
}
