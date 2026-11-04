/**
 * 事件驱动地观察 Zotero 数据目录，代替定时轮询。
 *
 * 设计要点（用户明确要求"不要周期性定时器"）：
 *  - 用 `fs.watch(dataDir, { recursive: true })` 监听 Zotero 数据目录；
 *  - 只有真正意味着"文献库变了"的路径才计入（sqlite 三件套与 `storage/` 下的附件）；
 *  - 变更先进防抖窗口，静默 `debounceMs` 后只通知一次，避免 Zotero 写库时刷出几十个事件；
 *  - 暂停时只计 suppressed，不调用 `onEvent`——暂停期间的累计由 state.ts 负责。
 *
 * 所有定时能力都可注入，单测用假时钟即可，不依赖真实 sleep。
 * @module dsh-obsidian-knowledge-evo/library/watch
 */
import { watch } from 'node:fs'

/** SQLite 主库/预写日志/共享内存：任意层级都算文献库变更。 */
const SQLITE_NAMES = new Set(['zotero.sqlite', 'zotero.sqlite-wal', 'zotero.sqlite-shm'])

/**
 * 判断某个相对路径的变动是否意味着"文献库变了"。
 * 先归一 `\` 为 `/`；命中 sqlite 三件套（看文件名）或以 `storage/` 开头（附件增删改）即为真。
 * `.tmp`、`logs/`、`cache/`、`better-bibtex*` 等噪声一律为假。
 * @param {string} relPath 相对 Zotero 数据目录的路径
 * @returns {boolean}
 */
export function isInterestingPath(relPath) {
  const rel = String(relPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!rel) return false
  const parts = rel.split('/').filter(Boolean)
  const base = (parts[parts.length - 1] ?? '').toLowerCase()
  if (SQLITE_NAMES.has(base)) return true
  // `storage/` 必须是路径第一段，避免把其他目录下的同名子目录误判进来。
  return rel.toLowerCase().startsWith('storage/')
}

/**
 * 防抖器：窗口内多次 trigger 只回调一次 onFire(count)。
 * `setTimer`/`clearTimer`/`now` 可注入，测试里用假计时器推进时间。
 * @param {{delayMs?:number, onFire?:(count:number)=>void, now?:()=>number, setTimer?:Function, clearTimer?:Function}} [options]
 * @returns {{trigger:Function, cancel:Function, pending:Function}}
 */
export function createDebouncer(options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const delayMs = Number(opts.delayMs)
  const wait = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 5000
  const onFire = typeof opts.onFire === 'function' ? opts.onFire : () => {}
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : setTimeout
  const clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : clearTimeout
  // 注入 now() 供调用方/测试统一时钟；调度本身交给 setTimer/clearTimer。
  void now

  let timerId = null
  let count = 0

  function cancel() {
    if (timerId !== null) {
      clearTimer(timerId)
      timerId = null
    }
    count = 0
  }

  function trigger() {
    count += 1
    // 每来一次就重新计时：以最后一次变更后的静默期为界。
    if (timerId !== null) clearTimer(timerId)
    timerId = setTimer(() => {
      timerId = null
      const fired = count
      count = 0
      try {
        onFire(fired)
      } catch {
        // onFire 自己的异常不能打断计时器/宿主进程；错误由调用方自行记录。
      }
    }, wait)
  }

  return {
    trigger,
    cancel,
    pending: () => timerId !== null,
  }
}

/** 监听器不可用时的空实现：stop 什么都不做，stats 全零。 */
function deadWatcher() {
  return {
    stop() {},
    stats: () => ({ triggers: 0, fired: 0, suppressed: 0, errors: 0 }),
  }
}

/**
 * 观察 Zotero 数据目录。监听失败（目录不存在、递归不受支持）不向上抛，
 * 只记日志并退回空实现，让同步运行本身继续。
 *
 * @param {{dataDir:string, debounceMs?:number, onEvent?:Function, isPaused?:Function, logger?:object}} options
 * @returns {{stop:Function, stats:Function}}
 */
export function watchZotero(options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const { dataDir, debounceMs = 5000, onEvent, isPaused } = opts
  // 默认 console，但只在出错时输出；成功路径保持静默。
  const logger = opts.logger ?? console
  const counters = { triggers: 0, fired: 0, suppressed: 0, errors: 0 }

  function logError(message, err) {
    counters.errors += 1
    const detail = err instanceof Error ? err.message : err == null ? '' : String(err)
    try {
      if (logger && typeof logger.error === 'function') {
        logger.error(`[library-watch] ${message}${detail ? '：' + detail : ''}`)
      }
    } catch {
      // 日志通道本身故障也不能让 watcher 崩掉
    }
  }

  function pausedNow() {
    if (typeof isPaused !== 'function') return false
    try {
      return Boolean(isPaused())
    } catch {
      return false
    }
  }

  let stopped = false
  const debouncer = createDebouncer({
    delayMs: debounceMs,
    onFire: (count) => {
      if (stopped) return
      counters.fired += 1
      if (pausedNow()) {
        // 暂停期间不通知；累计次数由 state.ts 的 pendingEvents 负责。
        counters.suppressed += 1
        return
      }
      if (typeof onEvent !== 'function') return
      const event = { at: new Date().toISOString(), count }
      try {
        const result = onEvent(event)
        // onEvent 允许是 async：异步失败只记日志，不影响后续事件。
        if (result && typeof result.then === 'function') {
          result.then(undefined, (err) => logError('onEvent 处理失败', err))
        }
      } catch (err) {
        logError('onEvent 处理失败', err)
      }
    },
  })

  let watcher
  try {
    watcher = watch(dataDir, { recursive: true }, (_eventType, filename) => {
      if (stopped) return
      if (!isInterestingPath(filename)) return
      counters.triggers += 1
      try {
        debouncer.trigger()
      } catch (err) {
        logError('防抖调度失败', err)
      }
    })
  } catch (err) {
    logError('无法监听 Zotero 数据目录', err)
    return deadWatcher()
  }

  try {
    // 监听器异步错误（如目录被删除）同样只记录，不让进程崩溃。
    if (watcher && typeof watcher.on === 'function') {
      watcher.on('error', (err) => logError('监听器异常', err))
    }
  } catch {
    // 某些平台的 FSWatcher 不支持 on('error')，忽略即可
  }

  /** 停止监听；幂等，可重复调用。 */
  function stop() {
    if (stopped) return
    stopped = true
    try {
      watcher.close()
    } catch {
      // 关闭失败不影响幂等语义
    }
    debouncer.cancel()
  }

  return {
    stop,
    stats: () => ({ ...counters }),
  }
}
