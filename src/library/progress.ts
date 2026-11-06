/**
 * 运行进度落盘：`<libraryDir>/progress.json`（面板读取）+ 逐页日志 `logs/ocr-*.log`。
 *
 * 进度只用于展示，任何读写失败都不能影响索引任务本身，所以这里所有 IO 都吞异常。
 * 写入节流：面板每 3 秒轮询一次，而 OCR 每页才发一条进度；节流 1 秒足够，
 * 也避免 1000 页的书把 progress.json 写成磁盘风暴。
 *
 * @module dsh-obsidian-knowledge-evo/library/progress
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const PROGRESS_FILE = 'progress.json'
export const PROGRESS_THROTTLE_MS = 1000

/** 进度文件路径：`<libraryDir>/progress.json`。 */
export function progressPath(libraryDir) {
  return join(String(libraryDir ?? ''), PROGRESS_FILE)
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 读进度：文件缺失、JSON 损坏、不是对象时返回 null（面板按"没有进度"处理）。
 * @returns {object|null}
 */
export function readProgress(libraryDir) {
  const file = progressPath(libraryDir)
  if (!libraryDir || !existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 原子写进度（临时文件 + rename），失败时抛给调用方决定是否吞掉。 */
export function writeProgress(libraryDir, value) {
  const file = progressPath(libraryDir)
  const tmp = file + '.tmp'
  mkdirSync(libraryDir, { recursive: true })
  writeFileSync(tmp, JSON.stringify(isPlainObject(value) ? value : {}, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
  return file
}

/**
 * 带节流的进度写入器：`update(patch)` 合并字段并安排落盘，`flush()` 立即落盘。
 *
 * 首次 update 时若磁盘上已有进度（上次运行留下的），先合并再覆盖；
 * `updatedAt` 在真正落盘那一刻刷新，所以"面板看到的时间"就是最后一次真实写入。
 */
export function createProgressWriter(libraryDir, options = {}) {
  const throttle = Number.isFinite(Number(options.throttleMs))
    ? Math.max(0, Number(options.throttleMs))
    : PROGRESS_THROTTLE_MS
  let current = isPlainObject(options.initial) ? { ...options.initial } : readProgress(libraryDir)
  let lastWrite = 0
  let timer = null
  let dirty = false

  const persist = () => {
    if (!dirty) return current
    dirty = false
    lastWrite = Date.now()
    current = { ...(current || {}), updatedAt: new Date(lastWrite).toISOString() }
    try {
      writeProgress(libraryDir, current)
    } catch {
      // 进度写不进去只影响展示，不能拖垮任务
    }
    return current
  }

  const schedule = () => {
    const wait = throttle - (Date.now() - lastWrite)
    if (wait <= 0) {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      persist()
      return
    }
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      persist()
    }, wait)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  return {
    update(patch) {
      current = { ...(current || {}), ...(isPlainObject(patch) ? patch : {}) }
      dirty = true
      schedule()
      return current
    },
    flush() {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      return persist()
    },
    current() {
      return current
    },
  }
}

/** 逐页日志路径：按天分文件，避免一本 1000 页的书把单个日志写到几百 KB。 */
export function progressLogPath(libraryDir, at = new Date()) {
  const stamp = at.toISOString().slice(0, 10)
  return join(String(libraryDir ?? ''), 'logs', 'ocr-' + stamp + '.log')
}

/** 追加一行逐页日志（带时分秒）；写不进去就算了。 */
export function appendProgressLog(libraryDir, line, at = new Date()) {
  if (!libraryDir || !line) return
  try {
    mkdirSync(join(String(libraryDir), 'logs'), { recursive: true })
    appendFileSync(progressLogPath(libraryDir, at), '[' + at.toISOString().slice(11, 19) + '] ' + line + '\n', 'utf8')
  } catch {
    // 日志失败不影响任务
  }
}

/** 把进度事件压成一行给人看：`KCFYG7KU 无线电电子学计量 (2/32) 第 55/972 页 OCR 36.2s`。 */
export function formatProgressLine(progress) {
  const p = isPlainObject(progress) ? progress : {}
  const doc = String(p.docId || '')
  const title = String(p.title || '')
  const queue = Number(p.docIndex) > 0 ? ' (' + p.docIndex + '/' + (Number(p.docTotal) || 0) + ')' : ''
  const pages = isPlainObject(p.pages) ? p.pages : {}
  const page = Number(pages.done) > 0 && Number(pages.total) > 0 ? ' 第 ' + pages.done + '/' + pages.total + ' 页' : ''
  const ocr = p.lastPage && p.lastPage.ocr === true ? ' OCR' : ''
  const cached = p.lastPage && p.lastPage.cached === true ? '（缓存）' : ''
  const seconds = p.lastPage && Number(p.lastPage.seconds) > 0 ? ' ' + p.lastPage.seconds + 's' : ''
  const head = [doc, title].filter(Boolean).join(' ')
  return (head + queue + page + ocr + cached + seconds).trim()
}
