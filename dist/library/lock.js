/**
 * 跨进程索引锁：插件面板与 `scripts/build-index.mjs` 都可能触发建索引，
 * 两个进程同时跑会重复 OCR、互相抢 Ollama，还会把同一条缓存页写两遍。
 *
 * 锁是 `<libraryDir>/index.lock` 里的一份 JSON（pid / host / startedAt）：
 *  - 用 `open(..., 'wx')` 独占创建，跨进程只有一个能成功；
 *  - 已存在时看 pid 是否还活着、锁龄是否超过 6 小时，过期就接管；
 *  - 释放时只删自己 pid 的锁，避免误删别人的。
 *
 * @module dsh-obsidian-knowledge-evo/library/lock
 */
import { existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, closeSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'

export const LOCK_FILE = 'index.lock'
/** 锁龄超过 6 小时视为异常残留（OCR 单篇最长也就这个量级）。 */
export const LOCK_STALE_MS = 6 * 60 * 60 * 1000

export function lockPath(libraryDir) {
  return join(String(libraryDir ?? ''), LOCK_FILE)
}

/** 读锁内容；不存在或损坏返回 null。 */
export function readLock(libraryDir) {
  const file = lockPath(libraryDir)
  if (!libraryDir || !existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function isPidAlive(pid) {
  const value = Number(pid)
  if (!Number.isInteger(value) || value <= 0) return false
  if (value === process.pid) return true
  try {
    process.kill(value, 0)
    return true
  } catch (error) {
    // EPERM 说明进程存在只是没权限探测；ESRCH 才是真的没了。
    return !!error && error.code === 'EPERM'
  }
}

/** 锁是否已过期：pid 不在了，或锁龄超过 LOCK_STALE_MS。 */
export function isLockStale(lock, now = Date.now()) {
  if (!lock) return true
  const started = Date.parse(String(lock.startedAt ?? ''))
  if (!Number.isFinite(started) || now - started > LOCK_STALE_MS) return true
  return !isPidAlive(lock.pid)
}

/** 给人看的一句话：pid、主机、已运行多久。 */
export function describeLock(lock, now = Date.now()) {
  if (!lock) return '未知任务'
  const started = Date.parse(String(lock.startedAt ?? ''))
  const minutes = Number.isFinite(started) ? Math.max(0, Math.round((now - started) / 60000)) : 0
  const who = [Number(lock.pid) > 0 ? 'pid ' + lock.pid : '', lock.host ? String(lock.host) : ''].filter(Boolean).join('，')
  return (who || '未知进程') + (minutes > 0 ? '，已运行 ' + minutes + ' 分钟' : '')
}

/**
 * 抢锁。
 * @returns {{ok:true, lock:object}|{ok:false, error:string, lock:object|null}}
 */
export function acquireLock(libraryDir, now = Date.now()) {
  if (!libraryDir) return { ok: false, error: '没有运行期目录，无法加锁', lock: null }
  try {
    mkdirSync(libraryDir, { recursive: true })
  } catch (error) {
    return { ok: false, error: '创建运行期目录失败：' + String(error?.message || error), lock: null }
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const existing = readLock(libraryDir)
    if (existing && !isLockStale(existing, now)) {
      return { ok: false, lock: existing, error: '已有任务在跑（' + describeLock(existing, now) + '）' }
    }
    if (existing) {
      try {
        unlinkSync(lockPath(libraryDir))
      } catch {
        // 被别人抢先删掉也没关系，交给下面独占创建判定
      }
    }
    let fd = null
    try {
      fd = openSync(lockPath(libraryDir), 'wx')
      const body = { pid: process.pid, host: hostname(), startedAt: new Date(now).toISOString() }
      writeFileSync(fd, JSON.stringify(body, null, 2) + '\n', 'utf8')
      closeSync(fd)
      return { ok: true, lock: body }
    } catch (error) {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // 已关闭
        }
      }
      if (error?.code !== 'EEXIST') {
        return { ok: false, error: '创建索引锁失败：' + String(error?.message || error), lock: null }
      }
    }
  }
  return { ok: false, error: '索引锁被占用（并发创建失败）', lock: readLock(libraryDir) }
}

/** 释放锁：只删本进程创建的那把。 */
export function releaseLock(libraryDir, current = process.pid) {
  const lock = readLock(libraryDir)
  if (!lock || lock.pid !== current) return false
  try {
    unlinkSync(lockPath(libraryDir))
    return true
  } catch {
    return false
  }
}
