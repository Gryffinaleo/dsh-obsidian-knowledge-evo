/**
 * 文献索引流水线：PDF → 页面文本（文本层优先，缺失页走本地 OCR）→ 分块 → 向量。
 *
 * 这里只管调度与状态，具体活儿都在 `py/` 下三个脚本里：
 *   doc_extract.py  逐页取文本，无文本层的页交给本地 Ollama 视觉模型（页级缓存可续跑）
 *   chunk.py        页内分块，永不跨页，以保证引用页码准确
 *   embed.py        批量嵌入并增量并入 `04Embedded-vector/<model>-<dim>/`
 *
 * 断点续跑由三层缓存保证：页面 JSONL（按 PDF 哈希）、OCR 页缓存（按页哈希）、
 * 向量索引（按分块 id 原地覆盖）。所以中断后重跑不会重复花钱。
 *
 * @module dsh-obsidian-knowledge-evo/library/pipeline
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { indexFingerprint, readDocs, upsertDocs } from './index-store.js'
import { MineruClient, MineruError, MINERU_MAX_FILE_BYTES, pagesFromContentList } from './mineru-client.js'
import { quotaView, recordUsage } from './mineru-quota.js'
import { pickMainAttachment } from './naming.js'

/** 分块器版本：改动分块规则时必须 +1，否则旧索引不会重建。 */
export const CHUNKER_VERSION = 1
/** 与 `py/doc_extract.py` 的 `EXTRACTOR_VERSION` 保持一致；语义一变就 +1。 */
export const EXTRACTOR_VERSION = 2
/** 与 `py/chunk.py` 的 `--target-chars` 默认值保持一致。 */
export const DEFAULT_CHUNK_CHARS = 900
/** python 侧逐页进度行的标记（写在 stderr，不污染 stdout 的 JSON 结果）。 */
export const PROGRESS_MARKER = '@@LIT_PROGRESS@@'
const STDOUT_CAP = 8 * 1024 * 1024
const STDERR_KEEP = 4000
export const PY_DIR = fileURLToPath(new URL('../../py/', import.meta.url))

export function scriptPath(name) {
  return join(PY_DIR, name)
}

/** 运行期目录（都在 `.dsh/runtime/library/` 下，不进四个内容区）。 */
export function runtimePaths(paths) {
  const library = paths?.LIBRARY ?? join(paths?.VAULT ?? '', '.dsh', 'runtime', 'library')
  return {
    library,
    pages: join(library, 'pages'),
    ocr: join(library, 'ocr-cache'),
    tmp: join(library, 'tmp'),
    logs: paths?.LIBRARY_LOGS ?? join(library, 'logs'),
  }
}

export function ensureRuntime(runtime) {
  for (const dir of [runtime.library, runtime.pages, runtime.ocr, runtime.tmp, runtime.logs]) mkdirSync(dir, { recursive: true })
  return runtime
}

/** 流式哈希（PDF 可能有几十 MB，不要整份读进内存）。 */
export async function sha1File(path) {
  const hash = createHash('sha1')
  await new Promise((resolvePromise, rejectPromise) => {
    const stream = createReadStream(path)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('end', resolvePromise)
    stream.on('error', rejectPromise)
  })
  return hash.digest('hex')
}

/**
 * 从一段 stderr 文本里切出完整的进度行，返回尚未换行的尾部。
 *
 * 进度行形如 `@@LIT_PROGRESS@@{"kind":"page",...}`；坏行直接跳过，
 * 不能让一条半截 JSON 把整次提取搞失败。
 * @param {string} buffer 累积的未处理文本
 * @param {(event:object)=>void} [onProgress]
 * @returns {string} 需要留到下一次 data 事件的尾部
 */
export function parseProgressLines(buffer, onProgress) {
  const text = String(buffer ?? '')
  const lines = text.split('\n')
  const rest = lines.pop() ?? ''
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith(PROGRESS_MARKER)) continue
    try {
      const event = JSON.parse(trimmed.slice(PROGRESS_MARKER.length))
      if (event && typeof event === 'object' && !Array.isArray(event) && typeof onProgress === 'function') onProgress(event)
    } catch {
      // 半截/损坏的进度行：丢掉这一条，等下一行
    }
  }
  return rest
}

/**
 * 跑一个输出 JSON 的 python 脚本并解析结果。
 * 脚本约定：progress 走 stderr（`@@LIT_PROGRESS@@` + 一行 JSON），最终结果是一份 JSON 走 stdout。
 *
 * `idleTimeoutMs` 是**停滞看门狗**：子进程这么长时间没有任何输出（stdout/stderr 都算）
 * 就杀掉并报错。OCR 单页可能要几十秒，但不会几分钟一声不吭；没有看门狗时，
 * 一次挂起的 Ollama 请求能让整条队列沉默几小时（现场就发生过）。
 */
export function runJson(pythonExe, script, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    let child
    try {
      child = spawn(pythonExe, [script, ...args], { windowsHide: true })
    } catch (error) {
      rejectPromise(error)
      return
    }
    let stdout = ''
    let stderr = ''
    let lineBuffer = ''
    let settled = false
    let timer = null
    let idleTimer = null
    const idleMs = Number(options.idleTimeoutMs) > 0 ? Number(options.idleTimeoutMs) : 0
    const finish = (ok, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (idleTimer) clearTimeout(idleTimer)
      if (ok) resolvePromise(value)
      else rejectPromise(value)
    }
    const touch = () => {
      if (!idleMs) return
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // 已经退出就算了
        }
        finish(false, new Error('python 停滞 ' + Math.round(idleMs / 1000) + ' 秒没有任何输出（'
          + basename(String(script)) + '）：' + stderr.slice(-300)))
      }, idleMs)
    }
    if (options.timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // 已经退出就算了
        }
        finish(false, new Error('python 超时（' + options.timeoutMs + 'ms）：' + basename(String(script))))
      }, options.timeoutMs)
    }
    touch()
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (stdout.length < STDOUT_CAP) stdout += chunk
      touch()
    })
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk).slice(-STDERR_KEEP)
      lineBuffer = parseProgressLines(lineBuffer + chunk, options.onProgress)
      if (typeof options.onStderr === 'function') options.onStderr(chunk)
      touch()
    })
    child.on('error', error => finish(false, error))
    child.on('close', code => {
      const text = extractPayload(stdout)
      if (!text) {
        finish(false, new Error('python 没有输出 JSON（exit=' + code + '）：' + stderr.slice(-400)))
        return
      }
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        finish(false, new Error('python 输出不是合法 JSON（exit=' + code + '）：' + text.slice(0, 300)))
        return
      }
      if (parsed && parsed.ok === false) {
        finish(false, new Error(String(parsed.error || 'python 报告失败')))
        return
      }
      finish(true, parsed)
    })
  })
}

/** 与 py/common.py 的 JSON_MARKER 保持一致。 */
export const JSON_MARKER = '@@LIT_JSON@@'

/**
 * 从 stdout 里取出结果 JSON。
 *
 * 不能直接 `JSON.parse(stdout)`：PyMuPDF 把损坏 PDF 的告警写在 **stdout**
 * （`MuPDF error: syntax error: ...`），会排在 JSON 前面把它冲掉。脚本侧改成
 * 输出一行带标记的 JSON，这里只取最后一个标记之后的内容；没有标记时退回整段
 * 解析，兼容旧脚本。
 */
export function extractPayload(stdout) {
  const text = String(stdout ?? '')
  const at = text.lastIndexOf(JSON_MARKER)
  if (at >= 0) {
    const rest = text.slice(at + JSON_MARKER.length)
    const line = rest.split('\n')[0].trim()
    if (line) return line
  }
  return text.trim()
}

/** 探测某个解释器能否 import pymupdf 与 numpy。 */
export function probePython(pythonExe) {
  return new Promise(resolvePromise => {
    let child
    try {
      child = spawn(pythonExe, ['-c', 'import pymupdf, numpy; print("ok")'], { windowsHide: true })
    } catch (error) {
      resolvePromise({ ok: false, pythonExe, error: String(error?.message || error) })
      return
    }
    let out = ''
    let err = ''
    let settled = false
    const done = value => {
      if (settled) return
      settled = true
      resolvePromise(value)
    }
    child.stdout.on('data', chunk => {
      out += chunk
    })
    child.stderr.on('data', chunk => {
      err += chunk
    })
    child.on('error', error => done({ ok: false, pythonExe, error: String(error?.message || error) }))
    child.on('close', code => done(code === 0 && out.includes('ok')
      ? { ok: true, pythonExe }
      : { ok: false, pythonExe, error: (err || out).trim().slice(-400) || '退出码 ' + code }))
  })
}

/**
 * 候选解释器顺序：显式配置 → 环境变量 → conda 环境 → PATH 上的常见名字。
 *
 * conda 那一步先做**静态检查**（看 site-packages 里有没有 pymupdf），再决定要不要
 * 启动它——逐个 spawn 探测要一秒钟一个，机器上装了几个环境就会卡住好几秒。
 */
export function pythonCandidates(settings = {}) {
  const list = [settings.pythonExe, process.env.DSH_LIBRARY_PYTHON, process.env.CONDA_PREFIX ? join(process.env.CONDA_PREFIX, pythonBinary()) : '']
  if (process.platform === 'win32') {
    const home = process.env.USERPROFILE ?? ''
    const local = process.env.LOCALAPPDATA ?? ''
    const roots = [
      'C:/ProgramData/miniconda3', 'C:/ProgramData/anaconda3', 'C:/ProgramData/Miniconda3',
      'C:/miniconda3', 'C:/anaconda3', 'D:/miniconda3', 'D:/anaconda3', 'E:/miniconda3', 'E:/anaconda3',
      join(home, 'miniconda3'), join(home, 'anaconda3'), join(home, 'Miniconda3'),
      join(local, 'miniconda3'), join(local, 'anaconda3'), join(local, 'Programs', 'Python'),
    ]
    for (const root of roots) {
      for (const candidate of interpretersUnder(root)) list.push(candidate)
    }
    list.push(join(local, 'Programs', 'Python', 'python.exe'))
  }
  list.push('python', 'python3', 'py')
  return [...new Set(list.filter(item => typeof item === 'string' && item.trim()))]
}

function pythonBinary() {
  return process.platform === 'win32' ? 'python.exe' : 'bin/python'
}

/** 某个安装根目录下，`site-packages` 里带 pymupdf 的解释器。 */
export function interpretersUnder(root) {
  const out = []
  if (!root || !existsSync(root)) return out
  const hasPyMuPdf = pythonRoot => {
    for (const marker of [join('Lib', 'site-packages', 'pymupdf'), join('lib', 'site-packages', 'pymupdf'), join('lib', 'python3', 'site-packages', 'pymupdf')]) {
      if (existsSync(join(pythonRoot, marker))) return true
    }
    return false
  }
  if (hasPyMuPdf(root)) out.push(join(root, pythonBinary()))
  const envs = join(root, 'envs')
  if (existsSync(envs)) {
    let names = []
    try {
      names = readdirSync(envs)
    } catch {
      names = []
    }
    for (const name of names) {
      const envRoot = join(envs, name)
      if (hasPyMuPdf(envRoot)) out.push(join(envRoot, pythonBinary()))
    }
  }
  return out
}

let cachedPython = null
/** 找到第一个可用的解释器（结果缓存，探测失败不缓存）。 */
export async function resolvePython(settings = {}) {
  if (settings.pythonExe && existsSync(settings.pythonExe)) {
    const probed = await probePython(settings.pythonExe)
    if (probed.ok) return probed.pythonExe
    throw new Error('配置的 pythonExe 不可用（需要 pymupdf 与 numpy）：' + settings.pythonExe + ' —— ' + probed.error)
  }
  if (cachedPython) return cachedPython
  const failures = []
  for (const candidate of pythonCandidates(settings)) {
    const probed = await probePython(candidate)
    if (probed.ok) {
      cachedPython = candidate
      return candidate
    }
    failures.push(candidate + ': ' + probed.error)
  }
  throw new Error('找不到带 pymupdf 与 numpy 的 python 解释器，试过：\n' + failures.join('\n'))
}

/** 读取 Ollama 模型清单，按 capabilities 分出视觉模型与嵌入模型（供配置卡下拉框使用）。 */
export async function listModels(settings = {}) {
  const base = String(settings.ollamaBaseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '')
  const response = await fetch(base + '/api/tags', { signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error('Ollama /api/tags 返回 ' + response.status)
  const payload = await response.json()
  const models = (payload?.models ?? []).map(item => ({
    name: item.name,
    size: Number(item.size) || 0,
    parameterSize: item?.details?.parameter_size ?? '',
    embeddingLength: Number(item?.details?.embedding_length) || 0,
    capabilities: Array.isArray(item?.capabilities) ? item.capabilities : [],
  }))
  return {
    vision: models.filter(item => item.capabilities.includes('vision')),
    embedding: models.filter(item => item.capabilities.includes('embedding')),
    all: models,
  }
}

/** 页面 JSONL 对应的缓存元数据文件。 */
export function pageMetaPath(runtime, docId) {
  return join(runtime.pages, docId + '.meta.json')
}

function readJsonSafe(path) {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 从 Zotero 的 `storage/<附件键>/` 目录里发现文献（只碰文件系统，不读数据库）。
 *
 * 每个附件键目录算一篇文献，主 PDF 按 Attanger 改名规则挑选——这正是插件与
 * 无界面重建脚本共用的同一套判定，避免两条路径给出不同的"主文件"。
 * @param {string} storageDir
 * @returns {Array<object>} 按路径排序的 doc 列表
 */
export function discoverStorageDocs(storageDir) {
  if (!storageDir || !existsSync(storageDir)) return []
  const docs = []
  const seenStem = new Set()
  for (const entry of readdirSync(storageDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const keyDir = join(storageDir, entry.name)
    let names = []
    try {
      names = readdirSync(keyDir, { withFileTypes: true }).filter(item => item.isFile()).map(item => item.name)
    } catch {
      continue
    }
    const { main, parsed } = pickMainAttachment(names.map(fileName => ({ fileName, pages: 0 })))
    if (!main) continue
    const pdfStem = basename(main.fileName).replace(/\.pdf$/i, '')
    // 同一份 PDF 被重复导入时会落在不同附件键下：按文件名去重，先到先得。
    if (seenStem.has(pdfStem)) continue
    seenStem.add(pdfStem)
    docs.push({
      docId: entry.name,
      pdfPath: join(keyDir, main.fileName),
      pdfStem,
      title: parsed?.title ?? pdfStem,
      author: parsed?.author ?? '',
      year: parsed?.year ?? '',
      citekey: '',
      notePath: '',
    })
  }
  docs.sort((a, b) => a.pdfPath.localeCompare(b.pdfPath))
  return docs
}

/** 该 PDF 的内容指纹，带 size+mtime 短路（同一文件不重复哈希）。 */export async function pdfFingerprint(doc, previous) {
  const info = statSync(doc.pdfPath)
  if (previous && previous.pdfSize === info.size && previous.pdfMtimeMs === info.mtimeMs && previous.pdfSha1) {
    return { pdfSha1: previous.pdfSha1, pdfSize: info.size, pdfMtimeMs: info.mtimeMs, rehashed: false }
  }
  return { pdfSha1: await sha1File(doc.pdfPath), pdfSize: info.size, pdfMtimeMs: info.mtimeMs, rehashed: true }
}

/**
 * 从 embed.py 的 stderr 里取"向量化到第几块"。
 * 行形如 `[embed] 320/1355 (24%) 4.1 块/秒`，一次 data 可能带多行，取最后一行。
 * @param {string} text
 * @returns {{done:number,total:number}|null}
 */
export function parseEmbedProgress(text) {
  const pattern = /\[embed\]\s+(\d+)\/(\d+)/g
  const source = String(text ?? '')
  let last = null
  let match
  while ((match = pattern.exec(source)) !== null) last = match
  if (!last) return null
  const done = Number(last[1])
  const total = Number(last[2])
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) return null
  return { done, total }
}

/**
 * 页面提取缓存是否可以复用。
 *
 * 只比 PDF 指纹和 OCR 模式还不够：提取语义变了（例如 `needsOcr` 从"文本稀疏页"
 * 改成"这一遍之后仍缺文本的页"）时，旧 meta 里的 needsOcr 会让一篇已经补完 OCR
 * 的书永远被反复选中、反复重嵌。所以提取器版本也要一致。
 * @param {object|null} meta `pages/<docId>.meta.json` 的内容
 * @param {{pdfSha1?:string, ocrMode?:string}} wanted
 */
export function canReuseExtract(meta, wanted = {}) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false
  if (Number(meta.extractor) !== EXTRACTOR_VERSION) return false
  if (String(meta.pdfSha1 ?? '') !== String(wanted.pdfSha1 ?? '')) return false
  if (String(meta.ocrMode ?? '') !== String(wanted.ocrMode ?? '')) return false
  return true
}

/** 与 `py/doc_extract.py` 的 `MIN_CACHE_CHARS` 对齐：低于它视为"这页缺文本"。 */
export const MIN_TEXT_CHARS = 10
/** MinerU 结果内容列表的本地缓存目录名（在运行期目录下）。 */
export const MINERU_CACHE_DIR = 'mineru-cache'
/** 缺文本页的墨迹占比低于它 → 判定为空白页（扫描书的章节隔页/装订背面）。 */
export const BLANK_INK_RATIO = 0.01
/**
 * MinerU 只差这么几页时不再弹气泡问用户，直接自动用本地 OCR 补这几页。
 * 扫描书里的整页图版/图谱常常 OCR 不出文本，为 1~3 页打断用户、来回点气泡
 * 不值得；超过阈值说明是整段正文没解析出来，才让用户决定整篇改走本地 OCR。
 */
export const MINERU_AUTO_LOCAL_PAGES = 20

/**
 * 本地 OCR 兜底前，把"已有页文本"整理成一份临时 JSONL：
 *  - 优先读 pages/<doc>.jsonl（可能因上次中断只写了一部分）；
 *  - 再合并 mineru-cache/<sha1>/*.content_list.json 里的页文本（按缓存文件名前缀
 *    的页段起点还原真实页码）。
 * 这样从 MinerU 失败切本地 OCR 时只补真正缺的页，不会把整本扫描书重 OCR。
 */
function buildMergedExistingPages(pagesFile, runtime, sha1, docId) {
  const rows = new Map()
  if (pagesFile && existsSync(pagesFile)) {
    try {
      for (const line of readFileSync(pagesFile, 'utf8').split('\n')) {
        const text = line.trim()
        if (!text) continue
        try {
          const row = JSON.parse(text)
          const page = Number(row?.page)
          const body = String(row?.text ?? '').trim()
          if (!Number.isInteger(page) || page <= 0) continue
          if (body.length >= MIN_TEXT_CHARS) {
            rows.set(page, { page, text: body, source: row.source || 'ocr' })
          } else if (String(row?.source || '') === 'blank') {
            // "这页没有可提取文本"的结论也要带上：否则整页图版/隔页会被
            // 每一轮当成缺文本页重新 OCR，面板一直报"OCR 失败"。
            rows.set(page, { page, text: '', source: 'blank' })
          }
        } catch {
          // 坏行跳过
        }
      }
    } catch {
      // 读不到旧页文件就当没有
    }
  }
  const dir = join(runtime.library, MINERU_CACHE_DIR, String(sha1 || ''))
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      const match = /^(\d+)-(\d+)-[^/]+\.json$/.exec(name)
      if (!match) continue
      const start = Number(match[1])
      if (!Number.isInteger(start)) continue
      let contentList
      try {
        contentList = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      } catch {
        continue
      }
      let pageTexts
      try {
        pageTexts = pagesFromContentList(contentList)
      } catch {
        continue
      }
      for (const [index, body] of pageTexts.entries()) {
        const page = start + Number(index)
        const text = String(body ?? '').trim()
        if (text.length >= MIN_TEXT_CHARS && !rows.has(page)) {
          rows.set(page, { page, text, source: 'mineru' })
        }
      }
    }
  }
  if (rows.size === 0) return ''
  const out = join(runtime.tmp, docId + '.existing.jsonl')
  writeFileSync(out, [...rows.values()].sort((a, b) => a.page - b.page).map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')
  return out
}
async function pageInkRatios(pythonExe, pdfPath, pages) {
  const out = new Map()
  if (!Array.isArray(pages) || pages.length === 0) return out
  try {
    const result = await runJson(pythonExe, scriptPath('page_ink.py'), [
      '--pdf', pdfPath,
      '--pages', pages.join(','),
    ], { timeoutMs: 120000, idleTimeoutMs: 60000 })
    for (const row of Array.isArray(result?.pages) ? result.pages : []) {
      const page = Number(row?.page)
      const ink = Number(row?.ink)
      if (Number.isInteger(page) && Number.isFinite(ink)) out.set(page, ink)
    }
  } catch {
    // 测量失败就当没有空白页信息
  }
  return out
}

/** 停止标记文件：面板「停止当前任务」写它，python 与 MinerU 轮询都会检查。 */
export function stopFilePath(runtime) {
  return join(runtime?.library ?? '', 'stop.flag')
}

/**
 * mineru 分支需要的用户决策（额度不足 / Token 无效）。
 * 不按"失败"记：宿主会把它转成面板气泡，等用户选"换 Ollama"或"停止+暂停同步"。
 */
export class MineruDecisionError extends Error {
  constructor(payload) {
    const message = String(payload?.message || 'MinerU 需要用户确认后才能继续')
    super(message)
    this.name = 'MineruDecisionError'
    this.code = 'MINERU_DECISION'
    this.payload = payload || {}
  }
}

/** OCR 后端解析：显式配置 > 运行期覆盖（本次任务临时切 Ollama）> 自动。 */export function resolveOcrProvider(settings = {}, override = null) {
  const forced = String(override || settings.ocrProviderOverride || '').trim()
  if (forced === 'ollama' || forced === 'mineru') return forced
  const configured = String(settings.ocrProvider || 'auto').trim()
  if (configured === 'ollama' || configured === 'mineru') return configured
  return String(settings.mineruApiToken || '').trim() ? 'mineru' : 'ollama'
}

/** 读取一份 JSONL；坏行跳过。 */
export function readJsonlFile(file) {
  if (!existsSync(file)) return []
  const rows = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const row = JSON.parse(trimmed)
      if (row && typeof row === 'object') rows.push(row)
    } catch {
      // 单行损坏只丢这一行
    }
  }
  return rows
}

/**
 * 把"缺文本页"按连续段分组，并保证单段不超过 MinerU 单次页数上限。
 * 只请求真正缺文本的页，连续页合并成一段（页间不夹带文本页），省额度。
 * @param {number[]} pages 1 基页码，升序
 * @param {number} maxPages
 * @returns {Array<{start:number,end:number}>}
 */
export function groupPageRanges(pages, maxPages = 200) {
  const list = Array.isArray(pages)
    ? [...new Set(pages.map(Number).filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
    : []
  const cap = Math.max(1, Math.min(600, Number(maxPages) || 200))
  const out = []
  let start = 0
  let last = 0
  const flush = () => {
    if (!start) return
    for (let from = start; from <= last; from += cap) out.push({ start: from, end: Math.min(last, from + cap - 1) })
    start = 0
    last = 0
  }
  for (const page of list) {
    if (!start) {
      start = page
      last = page
      continue
    }
    if (page === last + 1 && page - start + 1 <= cap) {
      last = page
      continue
    }
    flush()
    start = page
    last = page
  }
  flush()
  return out
}

/** MinerU 内容列表缓存路径：PDF 指纹 + 页段 + 模型/语言/范围。 */
export function mineruCachePath(runtime, pdfSha1, range, model, language, scope) {
  const key = [String(range.start), String(range.end), String(model), String(language), String(scope)].join('-')
  return join(runtime.library, MINERU_CACHE_DIR, String(pdfSha1), key + '.content_list.json')
}

function ensureDirFor(file) {
  try { mkdirSync(dirname(file), { recursive: true }) } catch { /* 目录已存在或权限问题，交给写文件报错 */ }
}

/** 拆出 PDF 的某段页码到临时文件（MinerU 单次请求页数/体积超限时用）。 */
async function splitPdfRange(pythonExe, source, out, range, onProgress) {
  ensureDirFor(out)
  const result = await runJson(pythonExe, scriptPath('pdf_tools.py'), [
    '--in', source,
    '--out', out,
    '--ranges', String(range.start) + '-' + String(range.end),
  ], { timeoutMs: 10 * 60 * 1000 })
  if (!existsSync(out)) throw new Error('PDF 拆段失败：' + String(result?.error || out))
  return out
}

/**
 * 跑一遍本地 OCR 提取（`doc_extract.py --ocr-cache`）。
 *
 * `existingPages` 非空时，已有文本的页直接复用，只 OCR 仍缺文本的页：
 * MinerU 失败转本地 OCR、以及 MinerU 只差几页时的自动兜底都走这里。
 */
async function runLocalExtraction(input) {
  const { doc, settings, runtime, pythonExe, pagesFile, existingPages, report, stopFile } = input
  report('extract')
  const pageTimeoutSeconds = Math.max(0, Math.round(Number(settings.ocrTimeoutMs ?? 0) / 1000))
  return runJson(pythonExe, scriptPath('doc_extract.py'), [
    '--pdf', doc.pdfPath,
    '--doc-id', doc.docId,
    '--out', pagesFile,
    '--ocr-cache', runtime.ocr,
    '--ocr-model', settings.ocrModel,
    '--host', settings.ollamaBaseUrl,
    '--dpi', String(settings.ocrDpi ?? 150),
    '--timeout', String(pageTimeoutSeconds),
    '--stop-file', stopFile,
    ...(existingPages ? ['--existing', existingPages] : []),
    ...(settings.ocrEnabled === false ? ['--no-ocr'] : []),
  ], {
    // 整篇不设硬性总超时（一本扫描书可能要跑很久），只靠"多久没输出"判定卡死。
    timeoutMs: 0,
    idleTimeoutMs: Number(settings.ocrStallTimeoutMs) > 0 ? Number(settings.ocrStallTimeoutMs) : 0,
    onProgress: event => {
      if (!event || typeof event !== 'object') return
      const phase = event.kind === 'doc' ? 'extract:doc' : event.kind === 'page' ? 'extract:page' : 'extract:progress'
      const { kind, ...rest } = event
      report(phase, rest)
    },
  })
}

/**
 * MinerU 分支：本地文本层先跑一遍（`--no-ocr`），只把缺文本页段交给 MinerU，
 * 再按页码合并回 pages JSONL。
 *
 * 返回 `{extract}` 或 `{stopped:true}`；额度不足/Token 问题抛 MineruDecisionError
 * 交给面板气泡处理。**预检在提交前完成**：额度不够时一个请求都不会发。
 */
async function extractPagesViaMineru(input) {
  const { doc, settings, runtime, pythonExe, stamp, pagesFile, report, shouldStop, stopFile } = input
  const stopped = () => (typeof shouldStop === 'function' && shouldStop()) || (stopFile && existsSync(stopFile))
  const localPagesFile = join(runtime.tmp, doc.docId + '.local.jsonl')
  report('mineru:plan')
  const local = await runJson(pythonExe, scriptPath('doc_extract.py'), [
    '--pdf', doc.pdfPath,
    '--doc-id', doc.docId,
    '--out', localPagesFile,
    '--no-ocr',
    '--stop-file', stopFile || '',
  ], {
    timeoutMs: 0,
    idleTimeoutMs: Number(settings.ocrStallTimeoutMs) > 0 ? Number(settings.ocrStallTimeoutMs) : 0,
    onProgress: event => {
      if (!event || typeof event !== 'object') return
      const { kind, ...rest } = event
      report(kind === 'doc' ? 'extract:doc' : kind === 'page' ? 'extract:page' : 'extract:progress', rest)
    },
  })
  if (local?.stopped === true) return { stopped: true, processed: local.processed ?? 0, pages: local.pages ?? 0 }

  const rows = readJsonlFile(localPagesFile)
  // 上一轮已经判定"没有可提取文本"的页：整页图版、图谱、隔页。它们不该再交给
  // MinerU 请求（省额度），也不该再计入 needsOcr（否则队列永远消不掉）。
  // 上一轮本地 OCR 已经补出文本的页同理——不能再向 MinerU 要一遍。
  const knownBlank = new Set()
  const previousTexts = new Map()
  if (existsSync(pagesFile)) {
    for (const row of readJsonlFile(pagesFile)) {
      const page = Number(row?.page)
      if (!Number.isInteger(page) || page <= 0) continue
      if (String(row?.source || '') === 'blank') {
        knownBlank.add(page)
        continue
      }
      const body = String(row?.text ?? '').trim()
      if (body.length >= MIN_TEXT_CHARS) previousTexts.set(page, body)
    }
  }
  const lowPages = rows
    .filter(row => {
      const page = Number(row.page)
      if (knownBlank.has(page)) return false
      if (String(row.text ?? '').trim().length >= MIN_TEXT_CHARS) return false
      return !previousTexts.has(page)
    })
    .map(row => Number(row.page))
  // 把"本地文本层 + 已有页文本 + 空白结论"合成最终页 JSONL，避免重跑时把
  // 上一轮已经 OCR 出来的页冲掉。
  const mergedRows = () => rows.map(row => {
    const page = Number(row.page)
    if (knownBlank.has(page)) return { ...row, text: '', source: 'blank', blank: true, chars: 0 }
    const previous = previousTexts.get(page)
    if (previous) return { ...row, text: previous, source: 'ocr', chars: previous.length }
    const body = String(row.text ?? '')
    return { ...row, text: body, chars: body.length }
  })
  const writeMergedPages = () => {
    const merged = mergedRows()
    writeFileSync(pagesFile, merged.map(row => JSON.stringify(row)).join('\n') + (merged.length ? '\n' : ''), 'utf8')
  }
  // ocr-pages：只请求缺文本页，省额度；whole-document：整篇请求（页码 1..总页数）。
  const totalPageCount = Number(local?.totalPages) || rows.length
  const requestedPages = settings.mineruScope === 'whole-document'
    ? Array.from({ length: totalPageCount }, (_, index) => index + 1)
    : lowPages
  const ranges = groupPageRanges(requestedPages, settings.mineruMaxPagesPerRequest)
  const baseExtract = {
    ok: true,
    extractor: EXTRACTOR_VERSION,
    docId: doc.docId,
    pages: rows.length,
    totalPages: local?.totalPages ?? rows.length,
    textPages: 0,
    ocrPages: 0,
    needsOcr: 0,
    ocrCached: 0,
    ocrFailed: local?.ocrFailed ?? 0,
    ocrSkipped: local?.ocrSkipped ?? 0,
    mineruPages: 0,
    mineruChunks: ranges.length,
    mineruCacheHits: 0,
    mineruModel: settings.mineruModel,
  }
  // 没有缺文本页：MinerU 一次都不用调。
  if (ranges.length === 0) {
    writeMergedPages()
    let textPages = 0
    for (const row of mergedRows()) if (String(row.text ?? '').trim().length >= MIN_TEXT_CHARS) textPages += 1
    return { extract: { ...baseExtract, textPages, needsOcr: 0 } }
  }

  const token = String(settings.mineruApiToken || '').trim()
  if (!token) {
    throw new MineruDecisionError({
      kind: 'token',
      message: '尚未配置 MinerU Token，但当前 OCR 后端选择了 MinerU。是否改用本地 Ollama 继续？',
      docId: doc.docId,
      title: doc.title || '',
    })
  }

  const pagesNeeded = ranges.reduce((sum, range) => sum + (range.end - range.start + 1), 0)
  const quota = quotaView(runtime.library, settings.mineruDailyPageLimit)
  if (quota.remaining < pagesNeeded) {
    throw new MineruDecisionError({
      kind: 'quota',
      message: 'MinerU 今日额度不足：本篇需要 ' + pagesNeeded + ' 页，今日剩余 ' + quota.remaining
        + ' 页（上限 ' + quota.limit + ' 页/天，明日重置）。是否改用本地 Ollama 继续？',
      docId: doc.docId,
      title: doc.title || '',
      pagesNeeded,
      pagesRemaining: quota.remaining,
      dailyLimit: quota.limit,
      day: quota.day,
    })
  }

  const client = new MineruClient({
    baseUrl: settings.mineruBaseUrl,
    token,
    pollIntervalMs: settings.mineruPollIntervalMs,
    requestTimeoutMs: settings.mineruRequestTimeoutMs,
  })
  const byPage = new Map()
  let apiPages = 0
  let cacheHits = 0

  for (const range of ranges) {
    if (stopped()) return { stopped: true, processed: 0, pages: rows.length }
    const cache = mineruCachePath(runtime, stamp.pdfSha1, range, settings.mineruModel, settings.mineruLanguage, settings.mineruScope)
    let contentList = null
    if (existsSync(cache)) {
      try {
        const parsed = JSON.parse(readFileSync(cache, 'utf8'))
        if (Array.isArray(parsed)) {
          contentList = parsed
          cacheHits += 1
        }
      } catch {
        contentList = null
      }
    }
    if (!contentList) {
      const totalPages = Number(local?.totalPages) || rows.length
      const wholeFile = range.start === 1 && range.end >= totalPages
      let source = doc.pdfPath
      let fileSize = 0
      try { fileSize = statSync(doc.pdfPath).size } catch { fileSize = 0 }
      if (!wholeFile || fileSize > MINERU_MAX_FILE_BYTES) {
        source = await splitPdfRange(pythonExe, doc.pdfPath, join(runtime.tmp, doc.docId + '.mineru-' + range.start + '-' + range.end + '.pdf'), range, report)
      }
      report('mineru:upload', { range: range.start + '-' + range.end, pages: range.end - range.start + 1 })
      let parsed
      try {
        parsed = await client.parseFile({
          filePath: source,
          fileName: basename(doc.pdfPath),
          modelVersion: settings.mineruModel,
          language: settings.mineruLanguage,
          shouldStop: stopped,
          onProgress: event => report('mineru:' + String(event?.phase || 'wait').split(':')[0], {
            range: range.start + '-' + range.end,
            ...(event?.state ? { state: event.state } : {}),
            ...(event?.progress ? { progress: event.progress } : {}),
          }),
        })
      } catch (error) {
        if (error?.name === 'AbortError' || stopped()) return { stopped: true, processed: 0, pages: rows.length }
        if (error instanceof MineruError && (error.code === 'MINERU_QUOTA_EXHAUSTED' || error.code === 'MINERU_TOKEN_INVALID' || error.code === 'MINERU_TOKEN_EXPIRED')) {
          throw new MineruDecisionError({
            kind: error.code === 'MINERU_QUOTA_EXHAUSTED' ? 'quota' : 'token',
            message: error.message + ' 是否改用本地 Ollama 继续？',
            docId: doc.docId,
            title: doc.title || '',
            pagesNeeded,
            pagesRemaining: Math.max(0, quota.remaining - apiPages),
            rawCode: error.rawCode ?? null,
          })
        }
        // 其他 MinerU 失败（解析失败/文件过大/网络/服务端错误）不该直接判整篇失败：
        // 交给面板问用户"是否改用本地 Ollama OCR 继续"。
        throw new MineruDecisionError({
          kind: 'failed',
          message: 'MinerU 无法完成本篇解析：' + String(error?.message || error) + '。是否改用本地 Ollama OCR 继续？',
          docId: doc.docId,
          title: doc.title || '',
          pagesNeeded,
          pagesRemaining: Math.max(0, quota.remaining - apiPages),
          dailyLimit: quota.limit,
          day: quota.day,
          rawCode: error?.rawCode ?? null,
        })
      }
      contentList = parsed.contentList
      // 只有真正调用过 API 的页段才记账；缓存命中不重复扣额度。
      apiPages += range.end - range.start + 1
      try {
        recordUsage(runtime.library, { pages: range.end - range.start + 1, files: 1, token })
      } catch { /* 记账失败不影响解析 */ }
      try {
        ensureDirFor(cache)
        writeFileSync(cache, JSON.stringify(contentList), 'utf8')
      } catch { /* 缓存写不进去下次再调，不阻断 */ }
    }
    const pageTexts = pagesFromContentList(contentList)
    for (const [pageIndex, text] of pageTexts.entries()) {
      const originalPage = range.start + Number(pageIndex)
      if (String(text ?? '').trim()) byPage.set(originalPage, String(text).trim())
    }
  }

  let textPages = 0
  let ocrPages = 0
  let needsOcr = 0
  let chars = 0
  // MinerU 请求了这些页却没有返回文本：先区分"真空白页"和"有内容但没解析出来"。
  // 空白页（扫描书的章节隔页/装订背面）本地 OCR 也只会得到空文本，不该反复问用户；
  // 只有确实有墨迹的页才需要拿本地 OCR 再试一次。
  const missingRequested = requestedPages.filter(page => !byPage.has(page))
  const blankPages = new Set(knownBlank)
  let contentMissing = missingRequested
  if (missingRequested.length > 0) {
    const ink = await pageInkRatios(pythonExe, doc.pdfPath, missingRequested)
    for (const page of missingRequested) {
      const ratio = ink.get(page)
      if (ratio !== undefined && ratio < BLANK_INK_RATIO) blankPages.add(page)
    }
    contentMissing = missingRequested.filter(page => !blankPages.has(page))
  }
  const merged = rows.map(row => {
    const page = Number(row.page)
    if (blankPages.has(page)) {
      // 真空白页：不产生 chunks，也不算 needsOcr；下次直接复用提取结果。
      return { ...row, text: '', source: 'blank', blank: true, chars: 0 }
    }
    const mineruText = byPage.get(page) || previousTexts.get(page)
    if (mineruText) {
      ocrPages += 1
      chars += mineruText.length
      return { ...row, text: mineruText, source: 'mineru', chars: mineruText.length }
    }
    const text = String(row.text ?? '')
    chars += text.length
    if (text.trim().length >= MIN_TEXT_CHARS) textPages += 1
    else needsOcr += 1
    return row
  })
  // 先把已有结果落盘：即使接下来要打断用户或自动兜底，已解析出的页文本和
  // "空白页"结论也保留，下一轮既不会重新请求 MinerU，也不会重新 OCR。
  writeFileSync(pagesFile, merged.map(row => JSON.stringify(row)).join('\n') + (merged.length ? '\n' : ''), 'utf8')

  if (contentMissing.length > 0) {
    // 只有几页补不出文本（扫描书里的整页图版、图谱、隔页）：自动用本地 OCR
    // 补这几页，不再让用户为了 1~3 页反复点气泡。只有整段正文没解析出来
    // （页数超过阈值）才问用户要不要整篇改用本地 OCR。
    if (contentMissing.length <= MINERU_AUTO_LOCAL_PAGES) {
      report('mineru:fallback', { pages: contentMissing.length, missingPages: contentMissing.slice(0, 50) })
      const existing = buildMergedExistingPages(pagesFile, runtime, stamp.pdfSha1, doc.docId)
      const local = await runLocalExtraction({
        doc, settings, runtime, pythonExe, pagesFile, existingPages: existing, report, stopFile,
      })
      if (local?.stopped === true) return { stopped: true, processed: local.processed ?? 0, pages: local.pages ?? 0 }
      return {
        extract: {
          ...baseExtract,
          ...local,
          mineruPages: apiPages,
          mineruChunks: ranges.length,
          mineruCacheHits: cacheHits,
        },
      }
    }
    const blankNote = blankPages.size > 0 ? '（另有 ' + blankPages.size + ' 页空白页已自动标记，无需 OCR）' : ''
    throw new MineruDecisionError({
      kind: 'failed',
      message: 'MinerU 完成后仍有 ' + contentMissing.length + '/' + requestedPages.length
        + ' 页没有文本' + blankNote + '，本篇无法完成 OCR。是否改用本地 OCR 补这些页？',
      docId: doc.docId,
      title: doc.title || '',
      pagesNeeded: contentMissing.length,
      pagesRemaining: Math.max(0, quota.remaining - apiPages),
      dailyLimit: quota.limit,
      day: quota.day,
      rawCode: null,
    })
  }
  report('mineru:merge', { pages: merged.length, mineruPages: ocrPages, needsOcr })
  return {
    extract: {
      ...baseExtract,
      textPages,
      ocrPages,
      needsOcr,
      ocrCached: cacheHits,
      chars,
      mineruPages: apiPages,
      mineruCacheHits: cacheHits,
    },
  }
}



/**
 * 单篇文献走完整条流水线。
 * @returns {Promise<object>} 写进 docs.jsonl 的条目；被停止时返回 `{ docId, stopped: true }`
 */
export async function indexDocument(input) {
  const { doc, settings, runtime, baseDir, pythonExe, force = false, previous = null, onProgress, shouldStop, ocrProviderOverride = null } = input
  if (!doc?.docId) throw new Error('doc.docId 必填')
  if (!existsSync(doc.pdfPath)) throw new Error('PDF 不存在：' + doc.pdfPath)
  const stopFile = stopFilePath(runtime)
  const report = (phase, extra = {}) => {
    if (typeof onProgress === 'function') onProgress({ docId: doc.docId, phase, ...extra })
  }
  const provider = resolveOcrProvider(settings, ocrProviderOverride)

  report('fingerprint')
  const stamp = await pdfFingerprint(doc, previous)
  const pagesFile = join(runtime.pages, doc.docId + '.jsonl')
  const metaFile = pageMetaPath(runtime, doc.docId)
  const cachedMeta = readJsonSafe(metaFile)
  // OCR 关闭时跑出来的页面文件不能复用：那些页当时是空的。提取模式与提取器版本
  // 一起写进缓存元数据，换 OCR 配置/后端或改提取语义都会自然重做。
  const ocrMode = settings.ocrEnabled === false
    ? 'off'
    : provider === 'mineru'
      ? 'mineru:' + String(settings.mineruModel || 'vlm') + ':' + String(settings.mineruScope || 'ocr-pages')
      : String(settings.ocrModel || 'default')
  const reusable = !force && existsSync(pagesFile)
    && canReuseExtract(cachedMeta, { pdfSha1: stamp.pdfSha1, ocrMode })
    // 上一遍仍有缺文本页时不能复用：否则 MinerU/OCR 永远不会被重新调用，
    // 队列里那几篇会一直“待 OCR”但既不补页、也不触发任何确认卡。
    && Number(cachedMeta?.needsOcr) === 0

  let extract
  if (reusable) {
    extract = cachedMeta
    report('extract:reuse', { pages: cachedMeta.pages, needsOcr: cachedMeta.needsOcr ?? 0 })
  } else if (provider === 'mineru' && settings.ocrEnabled !== false) {
    const result = await extractPagesViaMineru({ doc, settings, runtime, pythonExe, stamp, pagesFile, report, shouldStop, stopFile })
    if (result?.stopped) {
      report('stopped', { pages: result.pages ?? 0 })
      return { docId: doc.docId, stopped: true, processed: result.processed ?? 0, pages: result.pages ?? 0, message: '已停止（MinerU 解析未完成，已处理的页段已缓存）' }
    }
    extract = result.extract
    writeFileSync(metaFile, JSON.stringify({
      ...extract,
      extractor: extract.extractor ?? EXTRACTOR_VERSION,
      pdfSha1: stamp.pdfSha1,
      ocrMode,
    }, null, 2), 'utf8')
  } else {
    // MinerU 失败后用户选择本地 OCR：复用已有页文本（MinerU 已完成的页），
    // 只对仍缺文本的页跑本地 OCR，避免把整本书重 OCR。
    const fallbackFromMineru = /^mineru:/.test(String(cachedMeta?.ocrMode || ''))
    // 从 MinerU 失败切本地 OCR：把 pages 文件 + MinerU 缓存里的已有页文本合并，
    // 只对真正缺文本的页跑本地 OCR。
    const existingPages = fallbackFromMineru
      ? buildMergedExistingPages(pagesFile, runtime, cachedMeta?.pdfSha1, doc.docId)
      : ''
    extract = await runLocalExtraction({ doc, settings, runtime, pythonExe, pagesFile, existingPages, report, stopFile })
    if (extract?.stopped === true) {
      // 不写 pages meta：下次运行 must 重新抽这一篇。页 JSONL 与 OCR 缓存保留，
      // 重跑时文本页秒过、已 OCR 的页命中缓存。
      report('stopped', { processed: extract.processed ?? 0, pages: extract.pages ?? 0 })
      return { docId: doc.docId, stopped: true, processed: extract.processed ?? 0, pages: extract.pages ?? 0, message: '已停止（当前篇未完成）' }
    }
    writeFileSync(metaFile, JSON.stringify({
      ...extract,
      extractor: extract.extractor ?? EXTRACTOR_VERSION,
      pdfSha1: stamp.pdfSha1,
      ocrMode,
    }, null, 2), 'utf8')
  }

  report('chunk')
  const chunksFile = join(runtime.tmp, doc.docId + '.chunks.jsonl')
  const chunked = await runJson(pythonExe, scriptPath('chunk.py'), [
    '--in', pagesFile,
    '--doc-id', doc.docId,
    '--out', chunksFile,
    '--target-chars', String(Number(settings.chunkChars) || DEFAULT_CHUNK_CHARS),
  ], { timeoutMs: 30 * 60 * 1000, idleTimeoutMs: 10 * 60 * 1000 })

  report('embed', { chunks: chunked.chunks })
  const embedded = await runJson(pythonExe, scriptPath('embed.py'), [
    '--base-dir', baseDir,
    '--chunks', chunksFile,
    '--model', settings.embedModel,
    '--host', settings.ollamaBaseUrl,
    '--batch', String(Number(settings.embedBatch) || 8),
    '--replace-doc', doc.docId,
    '--stop-file', stopFile,
  ], {
    timeoutMs: 6 * 60 * 60 * 1000,
    idleTimeoutMs: 15 * 60 * 1000,
    // embed.py 每批往 stderr 打一行 `[embed] 320/1355 (24%) 4.1 块/秒`：
    // 嵌入阶段动辄十几分钟，面板要能显示"向量化到第几块"而不是一直停在分块。
    onStderr: text => {
      const chunk = parseEmbedProgress(text)
      if (chunk) report('embed:chunk', { chunksDone: chunk.done, chunksTotal: chunk.total })
    },
  })
  if (embedded?.stopped === true) {
    report('stopped', { chunks: chunked.chunks })
    return { docId: doc.docId, stopped: true, chunks: chunked.chunks, message: '已停止（本篇向量化未完成）' }
  }

  return {
    docId: doc.docId,
    citekey: doc.citekey ?? previous?.citekey ?? '',
    title: doc.title ?? previous?.title ?? '',
    author: doc.author ?? previous?.author ?? '',
    year: doc.year ?? previous?.year ?? '',
    pdfPath: doc.pdfPath,
    pdfStem: doc.pdfStem ?? basename(doc.pdfPath).replace(/\.pdf$/i, ''),
    notePath: doc.notePath ?? previous?.notePath ?? '',
    pdfSha1: stamp.pdfSha1,
    pdfSize: stamp.pdfSize,
    pdfMtimeMs: stamp.pdfMtimeMs,
    pages: extract.totalPages ?? extract.pages ?? 0,
    textPages: extract.textPages ?? 0,
    ocrPages: extract.ocrPages ?? 0,
    // 无文本层的页数：与 ocrPages 分开记，因为 `--no-ocr` 那一遍也要留下这个数，
    // 否则事后无法判断哪些文献还欠 OCR。
    needsOcr: extract.needsOcr ?? 0,
    ocrFailed: extract.ocrFailed ?? 0,
    ocrSkipped: extract.ocrSkipped ?? 0,
    extractor: extract.extractor ?? EXTRACTOR_VERSION,
    chunker: CHUNKER_VERSION,
    chunks: chunked.chunks ?? 0,
    chars: chunked.chars ?? 0,
    indexDir: embedded.indexDir ?? '',
    count: embedded.count ?? 0,
    fingerprint: indexFingerprint({ pdfSha1: stamp.pdfSha1, chunker: CHUNKER_VERSION, model: settings.embedModel }),
    indexedAt: new Date().toISOString(),
  }
}

/**
 * 建索引的处理顺序：待 OCR 页数少的先做。
 *
 * 这不是为了"快"，而是为了让面板尽早看到完成数增长：现场排在最前面的是一本
 * 1183 页的书，一旦它总是重跑，后面 31 篇（含 966 页扫描书）永远轮不到。
 * 页数相同按 docId 保证顺序稳定。
 */
export function orderDocsForIndex(docs, previous, settings = {}) {
  const list = Array.isArray(docs) ? docs.slice() : []
  const pendingOf = doc => {
    if (settings.ocrEnabled === false) return 0
    return Math.max(0, Number(previous?.get?.(doc.docId)?.needsOcr) || 0)
  }
  return list.sort((a, b) => {
    const pendingA = pendingOf(a)
    const pendingB = pendingOf(b)
    // 有待办的排前面（页数少的先做），已经索引好的排后面；
    // 否则 limit 截断会先选中那批本来就会秒跳过的文献。
    const groupA = pendingA > 0 ? 0 : 1
    const groupB = pendingB > 0 ? 0 : 1
    if (groupA !== groupB) return groupA - groupB
    if (pendingA !== pendingB) return pendingA - pendingB
    return String(a.docId).localeCompare(String(b.docId))
  })
}

/**
 * 这一篇本轮是否真的有事要做（分块/OCR/嵌入任一）。
 *
 * `orderDocsForIndex` 只排序，真正"会不会被跳过"要看 size+mtime+指纹+needsOcr；
 * 面板的「待办第 j/m 篇」必须在开跑前就知道 m，所以这里用同一套判定先算一遍。
 * stat 失败视为"要做"——真跑时会按失败记账，不让计数把错误藏起来。
 * @returns {boolean}
 */
export function needsIndexWork(doc, previous, settings = {}) {
  if (!previous) return true
  if (settings.ocrEnabled !== false && Number(previous.needsOcr) > 0) return true
  let info
  try {
    info = statSync(doc.pdfPath)
  } catch {
    return true
  }
  const expected = previous.pdfSha1
    ? indexFingerprint({ pdfSha1: previous.pdfSha1, chunker: CHUNKER_VERSION, model: settings.embedModel })
    : null
  return !(expected && previous.fingerprint === expected
    && previous.pdfSize === info.size && previous.pdfMtimeMs === info.mtimeMs)
}

/**
 * 全量/增量建索引。逐篇串行（OCR 与嵌入本来就吃满 CPU，并发只会互相抢）。
 * @returns {Promise<{total:number, processed:number, skipped:number, failed:number, chunks:number, errors:Array, seconds:number}>}
 */
export async function buildIndex(input) {
  const { docs, settings, runtime, baseDir, pythonExe, onProgress, shouldStop, force = false, limit = 0, ocrProviderOverride = null, onDocIndexed = null } = input
  // 覆盖可以是字符串（整轮）或 {provider, docId}（只对某一篇）。单篇解析失败时
  // 用户点的"是"只该补那一篇，不能让后面整本扫描书都改走本地 OCR。
  const override = ocrProviderOverride && typeof ocrProviderOverride === 'object'
    ? { provider: String(ocrProviderOverride.provider || ''), docId: String(ocrProviderOverride.docId || '') }
    : (ocrProviderOverride ? { provider: String(ocrProviderOverride), docId: '' } : null)
  const overrideForDoc = doc => {
    if (!override || !override.provider) return null
    if (override.docId && override.docId !== doc.docId) return null
    return override.provider
  }
  const started = Date.now()
  const previous = new Map(readDocs(baseDir).map(item => [item.docId, item]))
  // 先排序再截断：limit 的语义是"本轮最多处理几篇"，应当落在待办优先顺序上，
  // 而不是按目录顺序取前几篇（那会总是选中已经索引过、本轮直接跳过的文献）。
  const ordered = orderDocsForIndex(docs, previous, settings)
  const selected = Number(limit) > 0 ? ordered.slice(0, Number(limit)) : ordered
  // 待办队列：开跑前先算"真的要做"的篇数，面板上的「待办第 j/m 篇」用它；
  // docIndex/docTotal 继续表示本轮扫描位置，两个口径分开。
  const queue = force ? selected.slice() : selected.filter(doc => needsIndexWork(doc, previous.get(doc.docId) ?? null, settings))
  const summary = { total: selected.length, queueTotal: queue.length, queueProcessed: 0, processed: 0, skipped: 0, failed: 0, chunks: 0, pages: 0, ocrPages: 0, errors: [], indexedRecords: [], seconds: 0 }
  const seen = new Set()
  let queueIndex = 0

  for (let index = 0; index < selected.length; index += 1) {
    const doc = selected[index]
    if (typeof shouldStop === 'function' && shouldStop()) {
      summary.stopped = true
      break
    }
    const before = previous.get(doc.docId) ?? null
    const expected = before?.pdfSha1
      ? indexFingerprint({ pdfSha1: before.pdfSha1, chunker: CHUNKER_VERSION, model: settings.embedModel })
      : null
    let info = null
    try {
      info = statSync(doc.pdfPath)
    } catch (error) {
      summary.failed += 1
      summary.errors.push({ docId: doc.docId, error: String(error?.message || error) })
      continue
    }
    // size+mtime 都没动、指纹也算得出来 → 直接跳过，不再哈希 PDF。
    // 例外：上一遍留下 needsOcr（有页缺文本层）的文献不能被跳过，否则补 OCR 永远补不上；
    // `--no-ocr` 那一遍仍然照常跳过，不白跑。
    const pendingOcr = settings.ocrEnabled !== false && Number(before?.needsOcr) > 0
    if (!force && !pendingOcr && before && expected && before.fingerprint === expected
      && before.pdfSize === info.size && before.pdfMtimeMs === info.mtimeMs) {
      summary.skipped += 1
      if (typeof onProgress === 'function') onProgress({ docId: doc.docId, phase: 'skip', index: index + 1, total: selected.length })
      continue
    }
    queueIndex += 1
    summary.queueProcessed = queueIndex
    const where = { index: index + 1, total: selected.length, queueIndex, queueTotal: queue.length }
    try {
      if (typeof onProgress === 'function') {
        onProgress({ docId: doc.docId, phase: 'start', ...where, title: doc.title, author: doc.author, year: doc.year })
      }
      const record = await indexDocument({
        doc,
        settings,
        runtime,
        baseDir,
        pythonExe,
        force,
        previous: before,
        shouldStop,
        ocrProviderOverride: overrideForDoc(doc),
        // 把"第几篇/共几篇/标题"与待办位置都附到每个进度事件上，面板才能同时显示
        // "本轮扫到第 i/n 篇"和"待办做到第 j/m 篇"。
        onProgress: event => {
          if (typeof onProgress !== 'function') return
          onProgress({ ...event, ...where, title: doc.title, author: doc.author, year: doc.year })
        },
      })
      if (record?.stopped) {
        summary.stopped = true
        break
      }
      upsertDocs(baseDir, [record])
      previous.set(record.docId, record)
      seen.add(record.docId)
      // 每篇索引完立刻回调一次：控制器据此刷新该篇笔记的「索引状态」。
      // 旧实现只在整轮结束时批量刷新，几小时的长任务里所有笔记都停在
      // "未索引（排队中）"，看起来像卡住了。
      if (typeof onDocIndexed === 'function') {
        try {
          onDocIndexed(record)
        } catch {
          // 状态块写失败不能影响索引本身；整轮结束时还有一次兜底刷新。
        }
      }
      summary.indexedRecords.push(record)
      summary.processed += 1
      summary.chunks += Number(record.chunks) || 0
      summary.pages += Number(record.pages) || 0
      summary.ocrPages += Number(record.ocrPages) || 0
    } catch (error) {
      // MinerU 额度/Token 需要用户决定：不记失败，把决策交给宿主面板。
      if (error?.code === 'MINERU_DECISION') {
        summary.decision = error.payload || { kind: 'quota', message: String(error?.message || '') }
        break
      }
      summary.failed += 1
      summary.errors.push({ docId: doc.docId, error: String(error?.message || error) })
      if (typeof onProgress === 'function') onProgress({ docId: doc.docId, phase: 'error', ...where, title: doc.title, error: String(error?.message || error) })
    }
    summary.seconds = Math.round((Date.now() - started) / 1000)
  }
  summary.seconds = Math.round((Date.now() - started) / 1000)
  return summary
}

/**
 * 可入库的补充材料扩展名。
 *
 * Zotero 的 `.zotero-ft-cache`、`.json`、`.zotero-reader-state` 是内部缓存，
 * 不是补充材料；视频不转文本。这里只列真正能抽文本的类型。
 */
export const SUPPLEMENTARY_INDEX_EXT = Object.freeze([
  '.md', '.txt', '.csv', '.html', '.htm', '.docx', '.pptx', '.xlsx',
])

/** 补充材料条目是否可入库；返回 null 表示可入库，否则给出跳过原因。 */
export function supplementarySkipReason(entry) {
  if (!entry || !entry.rel) return '没有库内路径'
  const at = String(entry.rel).lastIndexOf('.')
  const ext = at >= 0 ? String(entry.rel).slice(at).toLowerCase() : ''
  if (ext === '.pdf') return 'PDF 补充材料由镜像转成 Markdown 后再入库（见补充材料解析产物）'
  if (!SUPPLEMENTARY_INDEX_EXT.includes(ext)) return '暂不支持解析 ' + (ext || '无扩展名') + ' 文件'
  return null
}

/** 补充材料的 docId：`<mainDocId>-sNN`，与主条目可分、排序稳定。 */
export function supplementaryDocId(mainDocId, num) {
  return String(mainDocId ?? '') + '-s' + String(Math.max(1, Number(num) || 1)).padStart(2, '0')
}

/** 从镜像记录里列出本轮可入库的补充材料目标。 */
export function supplementaryTargets(doc) {
  const list = Array.isArray(doc?.supplementary) ? doc.supplementary : []
  return list
    .map((entry, index) => ({ entry, num: Number(entry?.num) || index + 1 }))
    .filter(item => supplementarySkipReason(item.entry) === null)
    .map(item => ({
      rel: String(item.entry.rel),
      source: String(item.entry.source ?? ''),
      kind: String(item.entry.kind ?? 'copy'),
      num: item.num,
      docId: supplementaryDocId(doc.docId, item.num),
    }))
}

/**
 * 补充材料建索引：主 PDF 之外的补充文件也进同一向量库。
 *
 * 一篇主文献的补充材料各占一个 docId（`<main>-sNN`），记录里带 `parentDocId`
 * 与父笔记路径，检索引文仍指向父笔记。逐条串行，机制与主流程一致（指纹跳、
 * 分块不跨页、`--replace-doc` 原地覆盖）。
 *
 * @returns {Promise<{total:number, processed:number, skipped:number, failed:number, chunks:number, errors:Array, records:Array, seconds:number}>}
 */
export async function buildSupplementaryIndex(input) {
  const { vault, docs, settings, runtime, baseDir, pythonExe, onProgress, shouldStop } = input
  const started = Date.now()
  const previous = new Map(readDocs(baseDir).map(item => [item.docId, item]))
  const summary = { total: 0, processed: 0, skipped: 0, failed: 0, chunks: 0, errors: [], records: [], seconds: 0 }
  const model = settings.embedModel
  for (const doc of Array.isArray(docs) ? docs : []) {
    if (typeof shouldStop === 'function' && shouldStop()) {
      summary.stopped = true
      break
    }
    for (const target of supplementaryTargets(doc)) {
      if (typeof shouldStop === 'function' && shouldStop()) {
        summary.stopped = true
        break
      }
      summary.total += 1
      const sourcePath = join(String(vault ?? ''), target.rel)
      if (!existsSync(sourcePath)) {
        summary.failed += 1
        summary.errors.push({ docId: target.docId, error: '补充材料文件不存在：' + sourcePath })
        continue
      }
      try {
        const pdfSha1 = await sha1File(sourcePath)
        const fingerprint = indexFingerprint({ pdfSha1, chunker: CHUNKER_VERSION, model })
        const before = previous.get(target.docId) ?? null
        if (before && before.fingerprint === fingerprint && before.parentDocId === doc.docId) {
          summary.skipped += 1
          continue
        }
        if (typeof onProgress === 'function') onProgress({ docId: target.docId, phase: 'supplement', rel: target.rel, parentDocId: doc.docId })
        const pagesFile = join(runtime.pages, target.docId + '.jsonl')
        const extracted = await runJson(pythonExe, scriptPath('doc_text.py'), [
          '--in', sourcePath,
          '--doc-id', target.docId,
          '--out', pagesFile,
        ], { timeoutMs: 30 * 60 * 1000, idleTimeoutMs: 5 * 60 * 1000 })
        const chunksFile = join(runtime.tmp, target.docId + '.chunks.jsonl')
        const chunked = await runJson(pythonExe, scriptPath('chunk.py'), [
          '--in', pagesFile,
          '--doc-id', target.docId,
          '--out', chunksFile,
          '--target-chars', String(Number(settings.chunkChars) || DEFAULT_CHUNK_CHARS),
        ], { timeoutMs: 30 * 60 * 1000, idleTimeoutMs: 10 * 60 * 1000 })
        const embedded = await runJson(pythonExe, scriptPath('embed.py'), [
          '--base-dir', baseDir,
          '--chunks', chunksFile,
          '--model', model,
          '--host', settings.ollamaBaseUrl,
          '--batch', String(Number(settings.embedBatch) || 8),
          '--replace-doc', target.docId,
        ], { timeoutMs: 6 * 60 * 60 * 1000, idleTimeoutMs: 15 * 60 * 1000 })
        const record = {
          docId: target.docId,
          parentDocId: doc.docId,
          supplementary: { num: target.num, rel: target.rel, source: target.source, kind: target.kind },
          citekey: doc.citekey ?? '',
          title: (doc.title || doc.docId) + ' · 补充材料 ' + String(target.num).padStart(2, '0'),
          author: doc.author ?? '',
          year: doc.year ?? '',
          pdfPath: sourcePath,
          pdfStem: basename(target.rel).replace(/\.[^.]+$/i, ''),
          notePath: doc.notePath ?? '',
          pages: extracted.pages ?? extracted.totalPages ?? 0,
          textPages: extracted.textPages ?? 0,
          chunks: chunked.chunks ?? 0,
          chars: chunked.chars ?? 0,
          indexDir: embedded.indexDir ?? '',
          indexModel: model,
          fingerprint,
          indexedAt: new Date().toISOString(),
        }
        upsertDocs(baseDir, [record])
        previous.set(record.docId, record)
        summary.records.push(record)
        summary.processed += 1
        summary.chunks += Number(record.chunks) || 0
      } catch (error) {
        summary.failed += 1
        summary.errors.push({ docId: target.docId, error: String(error?.message || error) })
      }
    }
  }
  summary.seconds = Math.round((Date.now() - started) / 1000)
  return summary
}

/** 检索：转调 py/search.py，返回带引文行的命中列表。 */
export async function searchIndex(input) {
  const { settings, baseDir, query, pythonExe, top = 8, docId = '' } = input
  const args = ['--base-dir', baseDir, '--query', String(query ?? ''), '--top', String(top)]
  if (docId) args.push('--doc-id', docId)
  const result = await runJson(pythonExe, scriptPath('search.py'), args, { timeoutMs: 120000 })
  return result
}

/** 环境自检：解释器、Ollama、模型、索引现状。缺什么就明确说缺什么。 */
export async function doctorReport(input) {
  const { settings, runtime, baseDir } = input
  const checks = {
    python: { ok: false, pythonExe: null, error: '' },
    ollama: { ok: false, baseUrl: settings.ollamaBaseUrl, models: [], vision: [], embedding: [], error: '' },
    index: { ok: false, baseDir, dirs: [], docs: 0, error: '' },
    runtime: { ok: existsSync(runtime.library), dir: runtime.library, error: '' },
    layoutModel: { ok: false, path: settings.layoutModelPath || '', error: '' },
  }
  try {
    checks.python.pythonExe = await resolvePython(settings)
    checks.python.ok = true
  } catch (error) {
    checks.python.error = String(error?.message || error)
  }
  try {
    const models = await listModels(settings)
    checks.ollama.models = models.all.map(item => item.name)
    checks.ollama.vision = models.vision.map(item => item.name)
    checks.ollama.embedding = models.embedding.map(item => item.name)
    checks.ollama.ok = true
    if (!checks.ollama.vision.includes(settings.ocrModel)) checks.ollama.error = '缺少 OCR 模型 ' + settings.ocrModel
    else if (!checks.ollama.embedding.includes(settings.embedModel)) checks.ollama.error = '缺少嵌入模型 ' + settings.embedModel
    else checks.ollama.error = ''
  } catch (error) {
    checks.ollama.error = String(error?.message || error)
  }
  try {
    const { listIndexes, readDocs } = await import('./index-store.js')
    checks.index.dirs = listIndexes(baseDir).map(item => ({ name: item.name, model: item.model, dim: item.dim, count: item.count, updatedAt: item.updatedAt }))
    checks.index.docs = readDocs(baseDir).length
    checks.index.ok = checks.index.dirs.length > 0
    if (!checks.index.ok) checks.index.error = '还没有建立向量索引'
  } catch (error) {
    checks.index.error = String(error?.message || error)
  }
  if (settings.layoutModelPath) {
    checks.layoutModel.ok = existsSync(settings.layoutModelPath)
    if (!checks.layoutModel.ok) checks.layoutModel.error = '版面模型权重不存在'
  }
  return checks
}
