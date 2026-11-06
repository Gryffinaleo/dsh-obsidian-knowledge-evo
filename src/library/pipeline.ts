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
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { indexFingerprint, readDocs, upsertDocs } from './index-store.js'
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

/**
 * 单篇文献走完整条流水线。
 * @returns {Promise<object>} 写进 docs.jsonl 的条目
 */
export async function indexDocument(input) {
  const { doc, settings, runtime, baseDir, pythonExe, force = false, previous = null, onProgress } = input
  if (!doc?.docId) throw new Error('doc.docId 必填')
  if (!existsSync(doc.pdfPath)) throw new Error('PDF 不存在：' + doc.pdfPath)
  const report = (phase, extra = {}) => {
    if (typeof onProgress === 'function') onProgress({ docId: doc.docId, phase, ...extra })
  }

  report('fingerprint')
  const stamp = await pdfFingerprint(doc, previous)
  const pagesFile = join(runtime.pages, doc.docId + '.jsonl')
  const metaFile = pageMetaPath(runtime, doc.docId)
  const cachedMeta = readJsonSafe(metaFile)
  // OCR 关闭时跑出来的页面文件不能复用：那些页当时是空的。提取模式与提取器版本
  // 一起写进缓存元数据，换 OCR 配置或改提取语义都会自然重做。
  const ocrMode = settings.ocrEnabled === false ? 'off' : String(settings.ocrModel || 'default')
  const reusable = !force && existsSync(pagesFile)
    && canReuseExtract(cachedMeta, { pdfSha1: stamp.pdfSha1, ocrMode })

  let extract
  if (reusable) {
    extract = cachedMeta
    report('extract:reuse', { pages: cachedMeta.pages, needsOcr: cachedMeta.needsOcr ?? 0 })
  } else {
    report('extract')
    const pageTimeoutSeconds = Math.max(0, Math.round(Number(settings.ocrTimeoutMs ?? 0) / 1000))
    extract = await runJson(pythonExe, scriptPath('doc_extract.py'), [
      '--pdf', doc.pdfPath,
      '--doc-id', doc.docId,
      '--out', pagesFile,
      '--ocr-cache', runtime.ocr,
      '--ocr-model', settings.ocrModel,
      '--host', settings.ollamaBaseUrl,
      '--dpi', String(settings.ocrDpi ?? 150),
      '--timeout', String(pageTimeoutSeconds),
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
 * 全量/增量建索引。逐篇串行（OCR 与嵌入本来就吃满 CPU，并发只会互相抢）。
 * @returns {Promise<{total:number, processed:number, skipped:number, failed:number, chunks:number, errors:Array, seconds:number}>}
 */
export async function buildIndex(input) {
  const { docs, settings, runtime, baseDir, pythonExe, onProgress, shouldStop, force = false, limit = 0 } = input
  const started = Date.now()
  const previous = new Map(readDocs(baseDir).map(item => [item.docId, item]))
  // 先排序再截断：limit 的语义是"本轮最多处理几篇"，应当落在待办优先顺序上，
  // 而不是按目录顺序取前几篇（那会总是选中已经索引过、本轮直接跳过的文献）。
  const ordered = orderDocsForIndex(docs, previous, settings)
  const selected = Number(limit) > 0 ? ordered.slice(0, Number(limit)) : ordered
  const summary = { total: selected.length, processed: 0, skipped: 0, failed: 0, chunks: 0, pages: 0, ocrPages: 0, errors: [], seconds: 0 }
  const seen = new Set()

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
    try {
      if (typeof onProgress === 'function') {
        onProgress({ docId: doc.docId, phase: 'start', index: index + 1, total: selected.length, title: doc.title, author: doc.author, year: doc.year })
      }
      const record = await indexDocument({
        doc,
        settings,
        runtime,
        baseDir,
        pythonExe,
        force,
        previous: before,
        // 把"第几篇/共几篇/标题"附到每个进度事件上，面板才能显示当前文献。
        onProgress: event => {
          if (typeof onProgress !== 'function') return
          onProgress({ ...event, index: index + 1, total: selected.length, title: doc.title, author: doc.author, year: doc.year })
        },
      })
      upsertDocs(baseDir, [record])
      previous.set(record.docId, record)
      seen.add(record.docId)
      summary.processed += 1
      summary.chunks += Number(record.chunks) || 0
      summary.pages += Number(record.pages) || 0
      summary.ocrPages += Number(record.ocrPages) || 0
    } catch (error) {
      summary.failed += 1
      summary.errors.push({ docId: doc.docId, error: String(error?.message || error) })
      if (typeof onProgress === 'function') onProgress({ docId: doc.docId, phase: 'error', index: index + 1, total: selected.length, title: doc.title, error: String(error?.message || error) })
    }
    summary.seconds = Math.round((Date.now() - started) / 1000)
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
