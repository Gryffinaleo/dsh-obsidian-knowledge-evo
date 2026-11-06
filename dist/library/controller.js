/**
 * 文献子系统的运行时控制器：把索引、镜像、检索、暂停/恢复串成一个对象，
 * 再把它暴露成 `lit_*` 工具与 `/lit` 命令。
 *
 * 三条硬规则在这里落地：
 *  1. **事件驱动**：只有 Zotero 数据目录出现变动才同步（`watch.ts`），没有任何周期定时器；
 *     插件加载后最多补跑一次，可通过配置关掉。
 *  2. **可暂停**：暂停只累计待处理次数，不改文件；恢复时一次性排空。
 *  3. **不重叠**：同一时刻只允许一个同步/建索引任务在跑，重复触发只记录计数。
 *
 * @module dsh-obsidian-knowledge-evo/library/controller
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { VECTOR_DIR } from './detect.js'
import { listIndexes, readDocs } from './index-store.js'
import { acquireLock, isLockStale, readLock, releaseLock } from './lock.js'
import { ocrSummary } from './ocr-stats.js'
import {
  CHUNKER_VERSION,
  buildIndex,
  discoverStorageDocs,
  doctorReport,
  ensureRuntime,
  listModels,
  resolvePython,
  runtimePaths,
  searchIndex,
} from './pipeline.js'
import { appendProgressLog, createProgressWriter, formatProgressLine, readProgress } from './progress.js'
import { describeState, readState, updateState } from './state.js'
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
  const counters = { events: 0, syncs: 0, indexRuns: 0 }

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
      if (event.ocr === true && Number(event.elapsed) > 0) patch.lastOcrSeconds = Number(event.elapsed)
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
      pages: { done: 0, total: 0, ocrDone: 0, ocrTotal: 0 },
      chunks: { done: 0, total: 0 },
      lastPage: null,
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

  /** 索引用的 doc 列表：优先用镜像记下的主 PDF，没有镜像就走 storage 目录发现。 */
  function indexDocs() {
    const mirrored = Object.entries(state().docs ?? {})
      .filter(([, record]) => record?.mainPdf && existsSync(record.mainPdf))
      .map(([docId, record]) => ({
        docId,
        pdfPath: record.mainPdf,
        pdfStem: record.pdfStem || docId,
        title: record.title ?? '',
        author: record.author ?? '',
        year: record.year ?? '',
        citekey: record.citekey ?? '',
        notePath: record.notePath ?? '',
      }))
    if (mirrored.length) return mirrored
    const storage = join(currentSettings().zoteroDataDir || '', 'storage')
    return discoverStorageDocs(storage)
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
    beginProgress('index')
    let failure = null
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
        onProgress: event => {
          trackProgress(event)
          if (typeof input.onProgress === 'function') input.onProgress(event)
        },
      })
      counters.indexRuns += 1
      progress.update({
        state: 'idle',
        phase: 'done',
        message: '完成：处理 ' + summary.processed + ' 篇，失败 ' + summary.failed + ' 篇',
      })
      return { ok: summary.failed === 0, ...summary }
    } catch (error) {
      failure = error
      progress.update({ state: 'idle', phase: 'error', message: String(error?.message || error) })
      throw error
    } finally {
      if (!failure) progress.update({ state: 'idle' })
      progress.flush()
      releaseLock(libraryDir)
      slot.release(claim.previous)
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
        writeState: next => updateState(libraryDir, next),
      })
      // 镜像变了就顺手把向量化跟上，用户不必记着还要单独点一次索引。
      // 这里必须走 reentrant：外层占着 'sync'，普通 claim 会被自己挡掉。
      let indexed = null
      if (summary.mirrored > 0 && input.index !== false) {
        try {
          indexed = await runIndex({}, { reentrant: true })
        } catch (error) {
          indexed = { ok: false, error: String(error?.message || error) }
        }
      }
      updateState(libraryDir, { lastRunAt: new Date().toISOString(), lastRunResult: { ok: summary.ok, synced: summary.mirrored, skipped: summary.unchanged, failed: summary.failed, seconds: summary.seconds } })
      counters.syncs += 1
      return { ok: summary.ok, ...summary, indexed }
    } finally {
      slot.release(claim.previous)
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

  return {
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
    runSearch,
    get busy() {
      return slot.busy
    },
    /** 当前/上次进度（面板与 lit_status 共用；优先内存里的最新值）。 */
    progress() {
      return progress.current() ?? readProgress(libraryDir)
    },
    isPaused: () => state().paused === true,
    pause() {
      const next = updateState(libraryDir, { paused: true, pausedAt: new Date().toISOString() })
      return next
    },
    resume() {
      const next = updateState(libraryDir, { paused: false, pausedAt: null, pendingEvents: 0 })
      return next
    },
    /** 事件入口：暂停时只累计次数，否则跑一次增量同步。 */
    async onEvent(event) {
      counters.events += 1
      const current = state()
      if (current.paused) {
        updateState(libraryDir, { pendingEvents: (Number(current.pendingEvents) || 0) + 1, lastEventAt: event?.at ?? new Date().toISOString() })
        return { ok: true, suppressed: true }
      }
      updateState(libraryDir, { lastEventAt: event?.at ?? new Date().toISOString() })
      return runSync({})
    },
    async doctor() {
      const exe = await python().catch(() => '')
      return doctorReport({ settings: { ...currentSettings(), pythonExe: exe }, runtime, baseDir })
    },
  }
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
    skip: '跳过（无变化）',
    done: '已完成',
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
  const queue = Number(p.docIndex) > 0 ? ' 第 ' + p.docIndex + '/' + (Number(p.docTotal) || '?') + ' 篇' : ''
  const pages = p.pages && typeof p.pages === 'object' ? p.pages : {}
  const page = Number(pages.done) > 0 && Number(pages.total) > 0 ? '，第 ' + pages.done + '/' + pages.total + ' 页' : ''
  const phase = p.phase === 'done' ? '' : phaseLabel(p.phase)
  const prefix = p.state === 'running'
    ? '正在处理'
    : p.phase === 'error' ? '上次失败' : p.phase === 'done' ? '上次完成' : '上次停在'
  return prefix + '：' + head + queue + page + (phase ? '，' + phase : '')
}

/** 组装给人看的摘要文本（工具输出与 `/lit` 共用）。 */
export function formatStatus(controller) {
  const current = controller.state()
  const docs = readDocs(controller.baseDir)
  const indexes = listIndexes(controller.baseDir)
  const indexed = docs.filter(doc => doc.fingerprint).length
  const stats = ocrSummary(controller.libraryDir, docs)
  const progress = typeof controller.progress === 'function' ? controller.progress() : null
  const rows = [
    '状态：' + describeState(current),
    '库：' + controller.vaultPath,
    'Zotero：' + (controller.settings.zoteroDataDir || '未发现'),
    '向量目录：' + controller.baseDir,
    '模型：OCR ' + controller.settings.ocrModel + ' · 嵌入 ' + controller.settings.embedModel,
    '索引：' + (indexes.length
      ? indexes.map(item => item.name + '（' + item.count + ' 块，' + Math.round(item.bytes / 1048576) + ' MB）').join('；')
      : '尚未建立'),
    '文献：已索引 ' + indexed + '/' + docs.length + ' 篇；无文本层待 OCR ' + stats.pendingPages + ' 页（已处理 ' + stats.donePages + ' 页）',
    '当前：' + describeProgress(progress, controller.busy),
    '触发：文件事件驱动' + (controller.settings.autoSyncOnStart ? '，加载时补跑一次' : '，加载时不补跑') + '；累计事件 ' + controller.counters.events + ' 次',
  ]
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

/** 注册 `lit_*` 工具与 `/lit` 命令，返回统一清理函数。 */
export function registerLibrary(controller, ctx) {
  const disposers = []
  const tools = ctx?.tools
  const push = disposer => {
    if (typeof disposer === 'function') disposers.push(disposer)
  }

  if (tools && typeof tools.register === 'function') {
    push(tools.register(makeTool({
      name: 'lit_search',
      description: '在本地文献向量库里检索，返回可直接引用的片段（含笔记链接、页码、citekey）。用于回答"我库里哪篇讲了…"这类问题，绝不编造引文。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索问题或关键词，中英文均可。' },
          top: { type: 'number', description: '返回条数，默认 8。' },
          doc_id: { type: 'string', description: '限定只在这篇文献内检索（Zotero 附件 key）。' },
        },
        required: ['query'],
      },
      async execute(args) {
        const result = await controller.runSearch({ query: args.query, top: args.top, docId: args.doc_id })
        if (!result?.ok) return '检索失败：' + (result?.error || '未知原因')
        if (!result.hits?.length) return '没有命中。索引 ' + result.count + ' 块，可换关键词再试。'
        const rows = result.hits.map(hit => [
          hit.rank + '. ' + hit.citation,
          hit.heading ? '   章节：' + hit.heading : '',
          '   ' + String(hit.text).replace(/\s+/g, ' ').slice(0, 320),
        ].filter(Boolean).join('\n'))
        return '命中 ' + result.hits.length + ' 条（索引 ' + result.count + ' 块，耗时 ' + result.took + 's）：\n\n' + rows.join('\n\n')
      },
    })))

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
          result.indexed ? '随后索引：处理 ' + result.indexed.processed + ' 篇 / 新增 ' + result.indexed.chunks + ' 块' : '未触发索引',
          result.errors?.length ? '失败明细：' + result.errors.slice(0, 5).map(item => item.docId + ' ' + item.error).join('；') : '',
        ])
      },
    })))

    push(tools.register(makeTool({
      name: 'lit_pause',
      description: '暂停由 Zotero 变更触发的自动更新。暂停期间的变更只累计计数，不改动知识库。',
      parameters: { type: 'object', properties: {} },
      async execute() {
        const next = controller.pause()
        return '已暂停。' + describeState(next) + '。恢复用 lit_resume。'
      },
    })))

    push(tools.register(makeTool({
      name: 'lit_resume',
      description: '恢复自动更新，并立即把暂停期间累积的变更同步一次。',
      parameters: {
        type: 'object',
        properties: { sync_now: { type: 'boolean', description: '是否立刻同步一次，默认是。' } },
      },
      async execute(args) {
        const before = controller.state()
        const pending = Number(before.pendingEvents) || 0
        controller.resume()
        if (args.sync_now === false || pending === 0) return '已恢复。暂停期间累计 ' + pending + ' 次变更。'
        const result = await controller.runSync({})
        if (!result?.ok && result?.error) return '已恢复，但补跑同步失败：' + result.error
        return '已恢复，补跑完成：写入/更新 ' + result.mirrored + ' 条，失败 ' + result.failed + ' 条。'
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
      description: '自检：python 解释器、Ollama 服务与模型、向量索引、运行期目录、版面模型权重。缺什么会明确报出来。',
      parameters: { type: 'object', properties: {} },
      async execute() {
        const checks = await controller.doctor()
        const rows = [
          (checks.python.ok ? '✅' : '❌') + ' python：' + (checks.python.pythonExe || '未找到') + (checks.python.error ? '（' + checks.python.error + '）' : ''),
          (checks.ollama.ok ? '✅' : '❌') + ' Ollama：' + checks.ollama.baseUrl + ' · 视觉 ' + (checks.ollama.vision.join('、') || '无') + ' · 嵌入 ' + (checks.ollama.embedding.join('、') || '无') + (checks.ollama.error ? '（' + checks.ollama.error + '）' : ''),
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
        name: 'lit',
        description: '文献库：/lit status|sync|index|search <词>|models|doctor|pause|resume',
        input: { hint: 'status | sync | index | search <关键词> | models | doctor | pause | resume' },
        async handler(invocation) {
          try {
            if (invocation?.signal?.aborted) return { kind: 'error', text: '已取消' }
            const [sub, ...rest] = String(invocation?.rawInput ?? '').trim().split(/\s+/)
            return await runSubcommand(controller, String(sub ?? '').toLowerCase(), rest.join(' '))
          } catch (error) {
            return { kind: 'error', text: String(error?.message || error) }
          }
        },
      }))
    } catch (error) {
      if (typeof console?.warn === 'function') console.warn('[library] /lit 命令注册失败：' + String(error?.message || error))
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

async function runSubcommand(controller, sub, arg) {
  const ok = message => ({ kind: 'success', text: message })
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
    case 'resume': {
      controller.resume()
      const result = await controller.runSync({})
      return ok(result?.ok === false ? '已恢复，同步失败：' + (result.error || '') : '已恢复并同步：更新 ' + (result.mirrored ?? 0) + ' 条')
    }
    case 'sync': {
      const result = await controller.runSync({ force: arg.includes('force') })
      return ok(result?.ok === false ? '同步失败：' + (result.error || '') : '同步完成：写入/更新 ' + result.mirrored + ' 条，失败 ' + result.failed + ' 条')
    }
    case 'index': {
      const result = await controller.runIndex({ force: arg.includes('force') })
      return ok(result?.ok === false && result.error ? '索引失败：' + result.error : '索引：处理 ' + result.processed + ' 篇，失败 ' + result.failed + ' 篇，新增 ' + result.chunks + ' 块')
    }
    case 'search': {
      if (!arg.trim()) return { kind: 'error', text: '用法：/lit search <关键词>' }
      const result = await controller.runSearch({ query: arg, top: 8 })
      if (!result?.ok) return { kind: 'error', text: '检索失败：' + (result?.error || '') }
      return ok(result.hits.map(hit => hit.citation + '\n' + String(hit.text).replace(/\s+/g, ' ').slice(0, 200)).join('\n\n') || '没有命中')
    }
    default:
      return { kind: 'error', text: '未知子命令：' + sub + '（可用 status/sync/index/search/models/doctor/pause/resume）' }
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
