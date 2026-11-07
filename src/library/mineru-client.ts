/**
 * MinerU 精准解析 API 的窄客户端（纯在线 HTTP，不包含任何离线 MinerU 实现）。
 *
 * 流程（与官方文档一致）：
 *   1. POST /api/v4/file-urls/batch 申请上传链接（可带 page_ranges）；
 *   2. PUT 文件到返回的签名 URL（不需要 Content-Type）；
 *   3. 轮询 GET /api/v4/extract-results/batch/{batch_id}；
 *   4. done 后下载 full_zip_url，解出 `*_content_list.json`（带 page_idx，可按页合并）。
 *
 * 客户端只管协议与错误映射；额度预检/记账、页码合并、提示气泡在别处。
 * fetch / sleep / 时间源都可注入，测试用假服务即可，不触网。
 * @module dsh-obsidian-knowledge-evo/library/mineru-client
 */
import { readFile } from 'node:fs/promises'
import { inflateRawSync } from 'node:zlib'

/** 官方限制（文档：单文件 ≤200MB、≤600 页；提交/查询限流）。 */
export const MINERU_MAX_FILE_BYTES = 200 * 1024 * 1024
export const MINERU_MAX_PAGES_PER_REQUEST = 600
export const MINERU_SUBMIT_PER_MIN = 40
export const MINERU_POLL_PER_MIN = 900
export const MINERU_DEMO_URL = 'https://cdn-mineru.openxlab.org.cn/demo/example.pdf'

/** 带稳定机器码的错误；界面按 code 决定是否弹"换 Ollama"气泡。 */
export class MineruError extends Error {
  constructor(message, code = 'MINERU_ERROR', info = {}) {
    super(message)
    this.name = 'MineruError'
    this.code = code
    this.httpStatus = info.httpStatus
    this.rawCode = info.rawCode ?? null
    this.retryAfterSec = info.retryAfterSec ?? 0
    this.taskId = info.taskId
  }
}

/** 官方错误码 → 可操作的中文说明。 */
export const MINERU_ERROR_MESSAGES = Object.freeze({
  A0202: 'MinerU Token 无效：请检查是否复制完整（Bearer 前缀由插件自动加）。',
  A0211: 'MinerU Token 已过期：请到 mineru.net 重新生成 Token 并更新。',
  '-500': 'MinerU 传参错误：请检查请求参数类型。',
  '-10001': 'MinerU 服务异常，请稍后重试。',
  '-10002': 'MinerU 请求参数错误。',
  '-60001': 'MinerU 生成上传 URL 失败，请稍后重试。',
  '-60002': 'MinerU 无法识别文件类型。',
  '-60003': 'MinerU 文件读取失败：请确认文件已完整上传。',
  '-60004': 'MinerU 收到空文件：请上传有效文件。',
  '-60005': '文件超过 MinerU 大小限制（200MB）。',
  '-60006': '文件页数超过 MinerU 单次限制（600 页），请拆段。',
  '-60007': 'MinerU 模型服务暂不可用，请稍后重试。',
  '-60008': 'MinerU 文件读取超时，请检查 URL 是否可访问。',
  '-60009': 'MinerU 任务提交队列已满，请稍后重试。',
  '-60010': 'MinerU 解析失败，请稍后重试。',
  '-60011': 'MinerU 获取有效文件失败。',
  '-60012': 'MinerU 找不到任务：请确认 task_id 有效。',
  '-60013': 'MinerU 无权限访问该任务。',
  '-60014': 'MinerU 任务运行中，暂不支持删除。',
  '-60015': 'MinerU 文件转换失败，可尝试其他格式。',
  '-60016': 'MinerU 文件转换失败，请重试。',
  '-60017': 'MinerU 重试次数达到上限，请稍后再试。',
  '-60018': 'MinerU 每日解析任务数量已达上限，请明日再试。',
  '-60019': 'MinerU HTML 解析额度不足，请明日再试。',
  '-60020': 'MinerU 文件拆分失败，请重试。',
  '-60021': 'MinerU 读取文件页数失败，请重试。',
  '-60022': 'MinerU 网络读取失败，请稍后重试。',
  A0201: 'MinerU Token 缺失。',
})

/**
 * 把官方 code 映射成机器码 + 中文消息。
 * @param {string|number|null} rawCode
 * @returns {{code:string, message:string, fatal:boolean}}
 */
export function classifyMineruCode(rawCode) {
  const key = rawCode === undefined || rawCode === null ? '' : String(rawCode)
  if (key === 'A0202' || key === 'A0201') {
    return { code: 'MINERU_TOKEN_INVALID', message: MINERU_ERROR_MESSAGES[key], fatal: true }
  }
  if (key === 'A0211') {
    return { code: 'MINERU_TOKEN_EXPIRED', message: MINERU_ERROR_MESSAGES[key], fatal: true }
  }
  if (key === '-60018' || key === '-60019') {
    return { code: 'MINERU_QUOTA_EXHAUSTED', message: MINERU_ERROR_MESSAGES[key], fatal: true }
  }
  if (key === '-60005') return { code: 'MINERU_FILE_TOO_LARGE', message: MINERU_ERROR_MESSAGES[key], fatal: false }
  if (key === '-60006') return { code: 'MINERU_TOO_MANY_PAGES', message: MINERU_ERROR_MESSAGES[key], fatal: false }
  if (key === '-60009') return { code: 'MINERU_QUEUE_FULL', message: MINERU_ERROR_MESSAGES[key], fatal: false }
  return {
    code: 'MINERU_PARSE_FAILED',
    message: MINERU_ERROR_MESSAGES[key] || ('MinerU 解析失败' + (key ? '（' + key + '）' : '')),
    fatal: false,
  }
}

function abortError() {
  const error = new Error('operation aborted')
  error.name = 'AbortError'
  return error
}

/** 可被 shouldStop/signal 打断的 sleep。 */
export function createSleep(signal, shouldStop) {
  return ms => new Promise((resolve, reject) => {
    if (signal?.aborted || (typeof shouldStop === 'function' && shouldStop())) {
      reject(abortError())
      return
    }
    const timer = setTimeout(done, Math.max(0, Number(ms) || 0))
    function done() {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }
    function onAbort() {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      reject(abortError())
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/** 简单令牌桶：本地限速，避免把 MinerU 的 429 当正常路径。 */
export class TokenBucket {
  constructor(perMinute, opts = {}) {
    this.rate = Math.max(1, Number(perMinute) || 1) / 60000
    this.capacity = Math.max(1, Number(opts.burst) || 5)
    this.tokens = this.capacity
    this.updatedAt = Date.now()
  }

  refill(now = Date.now()) {
    const delta = now - this.updatedAt
    if (delta > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + delta * this.rate)
      this.updatedAt = now
    }
  }

  /** 取一个令牌；不够就等（最多 5 秒一轮，便于响应停止）。 */
  async acquire({ signal, shouldStop, sleep } = {}) {
    for (;;) {
      this.refill()
      if (this.tokens >= 1) {
        this.tokens -= 1
        return
      }
      const waitMs = Math.ceil((1 - this.tokens) / this.rate)
      await (sleep || createSleep(signal, shouldStop))(Math.min(waitMs, 5000))
    }
  }
}

function isAbort(error) {
  return error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')
}

// --------------------------------------------------------------------- ZIP

const EOCD = 0x06054b50
const CEN = 0x02014b50
const LOC = 0x04034b50

/**
 * 最小 ZIP 读取器：只解出文件名匹配的条目（MinerU 结果 zip 很小，整包进内存）。
 * 支持 store(0) 与 deflate(8)，足够读官方解析结果；不支持加密/zip64。
 * @param {Buffer} buffer
 * @param {(name:string)=>boolean} predicate
 * @returns {Map<string, Buffer>}
 */
export function readZipEntries(buffer, predicate) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new MineruError('MinerU 结果不是有效 zip', 'MINERU_ZIP')
  let eocd = -1
  const start = Math.max(0, buffer.length - 65557)
  for (let i = buffer.length - 22; i >= start; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new MineruError('MinerU 结果 zip 缺少中央目录', 'MINERU_ZIP')
  const entries = buffer.readUInt16LE(eocd + 10)
  const cdOffset = buffer.readUInt32LE(eocd + 16)
  const out = new Map()
  let offset = cdOffset
  for (let index = 0; index < entries; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CEN) break
    const method = buffer.readUInt16LE(offset + 10)
    const compSize = buffer.readUInt32LE(offset + 20)
    const nameLen = buffer.readUInt16LE(offset + 28)
    const extraLen = buffer.readUInt16LE(offset + 30)
    const commentLen = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const name = buffer.subarray(offset + 46, offset + 46 + nameLen).toString('utf8')
    offset += 46 + nameLen + extraLen + commentLen
    if (typeof predicate === 'function' && !predicate(name)) continue
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOC) continue
    const localNameLen = buffer.readUInt16LE(localOffset + 26)
    const localExtraLen = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const compressed = buffer.subarray(dataStart, dataStart + compSize)
    let data
    if (method === 0) data = Buffer.from(compressed)
    else if (method === 8) data = inflateRawSync(compressed)
    else continue
    out.set(name, data)
  }
  return out
}

/**
 * 从 MinerU 结果 zip 里取内容列表 JSON（文件名形如 `<uuid>_content_list.json`）。
 * @param {Buffer} zipBuffer
 * @returns {Array<object>}
 */
export function contentListFromZip(zipBuffer) {
  const entries = readZipEntries(zipBuffer, name => /(^|\/)[^/]*content_list\.json$/i.test(name))
  const first = [...entries.entries()][0]
  if (!first) throw new MineruError('MinerU 结果 zip 里没有 content_list.json', 'MINERU_ZIP')
  try {
    const parsed = JSON.parse(first[1].toString('utf8'))
    if (!Array.isArray(parsed)) throw new Error('not an array')
    return parsed
  } catch (error) {
    throw new MineruError('MinerU content_list.json 解析失败：' + String(error?.message || error), 'MINERU_ZIP')
  }
}

// ------------------------------------------------------------- content list

function textOf(value) {
  if (value === undefined || value === null) return ''
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join('\n')
  return String(value).trim()
}

/**
 * 一页 content_list 块 → 纯文本（保留阅读顺序；表格优先 table_body，图片只留标题/说明）。
 * @param {Array<object>} blocks
 * @returns {string}
 */
export function pageTextFromBlocks(blocks) {
  const rows = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== 'object') continue
    const type = String(block.type || '')
    if (type === 'table') {
      const caption = textOf(block.table_caption)
      const body = textOf(block.table_body)
      if (caption) rows.push(caption)
      if (body) rows.push(body)
      continue
    }
    if (type === 'image') {
      const caption = textOf(block.image_caption)
      if (caption) rows.push(caption)
      continue
    }
    const text = textOf(block.text)
    if (text) rows.push(text)
  }
  return rows.join('\n\n').trim()
}

/**
 * content_list（page_idx 从 0 开始）→ Map<页码(0 基), 页文本>。
 * @param {Array<object>} contentList
 * @returns {Map<number, string>}
 */
export function pagesFromContentList(contentList) {
  const byPage = new Map()
  for (const block of Array.isArray(contentList) ? contentList : []) {
    const page = Number(block?.page_idx)
    if (!Number.isInteger(page) || page < 0) continue
    if (!byPage.has(page)) byPage.set(page, [])
    byPage.get(page).push(block)
  }
  const out = new Map()
  for (const [page, blocks] of byPage.entries()) out.set(page, pageTextFromBlocks(blocks))
  return out
}

// ------------------------------------------------------------------ client

function normalizeBaseUrl(value) {
  return String(value ?? '').trim().replace(/\/+$/, '')
}

/**
 * @typedef {object} MineruClientOptions
 * @property {string} baseUrl
 * @property {string} token
 * @property {typeof fetch} [fetchImpl]
 * @property {(ms:number)=>Promise<void>} [sleepImpl]
 * @property {number} [pollIntervalMs]
 * @property {number} [requestTimeoutMs]
 * @property {number} [submitPerMin]
 * @property {number} [pollPerMin]
 * @property {string} [userAgent]
 */
export class MineruClient {
  constructor(options = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl || 'https://mineru.net')
    this.token = String(options.token || '').trim()
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
    this.pollIntervalMs = Math.max(500, Number(options.pollIntervalMs) || 3000)
    this.requestTimeoutMs = Math.max(10000, Number(options.requestTimeoutMs) || 600000)
    this.userAgent = options.userAgent || 'dsh-obsidian-knowledge-evo'
    this.submit = new TokenBucket(options.submitPerMin ?? MINERU_SUBMIT_PER_MIN)
    this.poll = new TokenBucket(options.pollPerMin ?? MINERU_POLL_PER_MIN)
    this._sleepImpl = typeof options.sleepImpl === 'function' ? options.sleepImpl : null
  }

  tokenConfigured() {
    return this.token.length > 0
  }

  authHeaders(extra = {}) {
    return { ...(this.token ? { Authorization: 'Bearer ' + this.token } : {}), ...extra }
  }

  sleep(signal, shouldStop) {
    if (this._sleepImpl) return this._sleepImpl
    return createSleep(signal, shouldStop)
  }

  async request(url, init = {}, { signal, shouldStop } = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs)
    const onAbort = () => controller.abort()
    signal?.addEventListener?.('abort', onAbort, { once: true })
    try {
      if (signal?.aborted || (typeof shouldStop === 'function' && shouldStop())) throw abortError()
      return await this.fetchImpl(url, {
        ...init,
        signal: controller.signal,
        headers: { 'User-Agent': this.userAgent, ...(init.headers || {}) },
      })
    } catch (error) {
      if (isAbort(error)) {
        if (signal?.aborted || (typeof shouldStop === 'function' && shouldStop())) throw abortError()
        throw new MineruError('MinerU 请求超时（' + this.requestTimeoutMs + 'ms），请稍后重试或增大超时。', 'MINERU_TIMEOUT')
      }
      throw new MineruError('无法连接 MinerU API：' + String(error?.message || error), 'MINERU_NETWORK')
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
  }

  async requestJson(url, init, options = {}) {
    let response
    for (let attempt = 0; ; attempt += 1) {
      response = await this.request(url, init, options)
      if (response.status === 429 && attempt < 2) {
        const retryAfter = Number(response.headers?.get?.('retry-after')) || 30
        await this.sleep(options.signal, options.shouldStop)(Math.min(120, Math.max(1, retryAfter)) * 1000)
        continue
      }
      break
    }
    const text = await response.text().catch(() => '')
    let payload = null
    if (text) {
      try { payload = JSON.parse(text) } catch { payload = null }
    }
    if (response.status === 401 || response.status === 403) {
      throw new MineruError('MinerU Token 校验失败（HTTP ' + response.status + '）：请在设置中更新 Token。', 'MINERU_TOKEN_INVALID', { httpStatus: response.status })
    }
    if (response.status === 429) {
      const retryAfter = Number(response.headers?.get?.('retry-after')) || 30
      throw new MineruError('MinerU 接口限频（HTTP 429）：请降低并发或稍后重试。', 'MINERU_RATE_LIMITED', { httpStatus: 429, retryAfterSec: Math.min(120, retryAfter) })
    }
    if (!response.ok) {
      const classified = classifyMineruCode(payload?.code)
      throw new MineruError('MinerU 请求失败（HTTP ' + response.status + '）：' + (payload?.msg || text.slice(0, 300)), classified.code, { httpStatus: response.status, rawCode: payload?.code })
    }
    if (!payload) throw new MineruError('MinerU 返回不是合法 JSON', 'MINERU_HTTP', { httpStatus: response.status })
    if (payload.code !== 0) {
      const classified = classifyMineruCode(payload.code)
      throw new MineruError(classified.message, classified.code, { httpStatus: response.status, rawCode: payload.code })
    }
    return payload
  }

  /**
   * 测试 Token：提交官方 1 页演示 PDF（会消耗 1 页额度）。
   * @returns {Promise<{ok:boolean, taskId?:string, message:string}>}
   */
  async testToken(options = {}) {
    if (!this.tokenConfigured()) return { ok: false, message: '尚未填写 MinerU Token。' }
    await this.submit.acquire({ ...options, sleep: this.sleep(options.signal, options.shouldStop) })
    try {
      const payload = await this.requestJson(this.baseUrl + '/api/v4/extract/task', {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ url: MINERU_DEMO_URL, model_version: 'vlm' }),
      }, options)
      return { ok: true, taskId: payload?.data?.task_id, message: 'Token 有效（已提交 1 页测试任务，消耗 1 页额度）。' }
    } catch (error) {
      return { ok: false, message: String(error?.message || error) }
    }
  }

  /**
   * 解析一个 PDF 分片：申请上传链接 → 上传 → 轮询 → 下载 zip → 解析内容列表。
   * @param {{filePath:string, fileName:string, pageRanges?:string, modelVersion?:string, language?:string, enableFormula?:boolean, enableTable?:boolean, signal?:AbortSignal, shouldStop?:Function, onProgress?:Function}} input
   * @returns {Promise<{batchId:string, taskId:string, contentList:Array<object>, pages:Map<number,string>}>}
   */
  async parseFile(input) {
    if (!this.tokenConfigured()) throw new MineruError('未配置 MinerU Token。', 'MINERU_TOKEN_INVALID')
    const { signal, shouldStop, onProgress } = input
    const sleep = this.sleep(signal, shouldStop)
    const report = (phase, extra) => {
      if (typeof onProgress === 'function') onProgress({ phase, ...extra })
    }
    const bytes = await readFile(input.filePath)
    if (bytes.length > MINERU_MAX_FILE_BYTES) {
      throw new MineruError('文件超过 MinerU 200MB 限制：' + input.filePath, 'MINERU_FILE_TOO_LARGE')
    }
    await this.submit.acquire({ signal, shouldStop, sleep })
    const body = {
      files: [{
        name: input.fileName,
        ...(input.pageRanges ? { page_ranges: input.pageRanges } : {}),
      }],
      model_version: input.modelVersion || 'vlm',
      language: input.language || 'ch',
      enable_formula: input.enableFormula !== false,
      enable_table: input.enableTable !== false,
    }
    report('upload:request', { fileName: input.fileName, pageRanges: input.pageRanges || '' })
    const created = await this.requestJson(this.baseUrl + '/api/v4/file-urls/batch', {
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    }, { signal, shouldStop })
    const batchId = created?.data?.batch_id
    const uploadUrl = created?.data?.file_urls?.[0]
    if (!batchId || !uploadUrl) throw new MineruError('MinerU 没有返回上传链接。', 'MINERU_HTTP')
    report('upload:put', { batchId })
    const uploaded = await this.request(uploadUrl, { method: 'PUT', body: bytes }, { signal, shouldStop })
    if (!uploaded.ok) throw new MineruError('MinerU 文件上传失败（HTTP ' + uploaded.status + '）。', 'MINERU_UPLOAD_FAILED', { httpStatus: uploaded.status })
    report('wait:submit', { batchId })

    const deadline = Date.now() + this.requestTimeoutMs
    let last = null
    for (;;) {
      if (Date.now() > deadline) {
        throw new MineruError('MinerU 解析等待超时（' + this.requestTimeoutMs + 'ms），任务仍在服务端；加大 mineruRequestTimeoutMs 或稍后重试。', 'MINERU_TIMEOUT', { taskId: last?.taskId })
      }
      await this.poll.acquire({ signal, shouldStop, sleep })
      const payload = await this.requestJson(this.baseUrl + '/api/v4/extract-results/batch/' + encodeURIComponent(batchId), {
        method: 'GET',
        headers: this.authHeaders(),
      }, { signal, shouldStop })
      const results = Array.isArray(payload?.data?.extract_result) ? payload.data.extract_result : []
      const item = results[0] || null
      if (!item) {
        report('wait:running', { batchId, state: 'pending' })
        await sleep(this.pollIntervalMs)
        continue
      }
      last = {
        taskId: item.task_id,
        state: item.state,
        fullZipUrl: item.full_zip_url,
        errCode: item.err_code,
        errMsg: item.err_msg,
        progress: item.extract_progress,
      }
      if (item.state === 'done') break
      if (item.state === 'failed') {
        const classified = classifyMineruCode(item.err_code)
        throw new MineruError(classified.message + (item.err_msg ? '：' + item.err_msg : ''), classified.code, { rawCode: item.err_code, taskId: item.task_id })
      }
      report('wait:running', { batchId, state: item.state, progress: item.extract_progress })
      await sleep(this.pollIntervalMs)
    }

    if (!last?.fullZipUrl) throw new MineruError('MinerU 任务完成但没有返回结果 zip。', 'MINERU_HTTP')
    report('collect:download', { batchId, taskId: last.taskId })
    const zipResponse = await this.request(last.fullZipUrl, { method: 'GET' }, { signal, shouldStop })
    if (!zipResponse.ok) throw new MineruError('MinerU 结果下载失败（HTTP ' + zipResponse.status + '）。', 'MINERU_DOWNLOAD_FAILED')
    const zipBuffer = Buffer.from(await zipResponse.arrayBuffer())
    const contentList = contentListFromZip(zipBuffer)
    report('collect:done', { batchId, taskId: last.taskId, blocks: contentList.length })
    return {
      batchId,
      taskId: last.taskId,
      contentList,
      pages: pagesFromContentList(contentList),
    }
  }
}
