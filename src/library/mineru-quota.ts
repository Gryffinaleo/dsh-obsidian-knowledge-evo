/**
 * MinerU 每日额度账本（本地记账，官方 API 是权威）。
 *
 * MinerU 官方规则：每个账号每天 2000 页最高优先级解析额度，超出部分优先级降低；
 * 文件提交与结果查询另有每分钟限流。这里只做两件事：
 *  1. 按**本地日期**记录今天已经成功解析了多少页/多少文件，用来在面板展示与
 *     在提交前做"今日剩余够不够"的预检——不够就弹气泡问用户，而不是先扣额度。
 *  2. 账本与 Token 指纹绑定；换 Token 后旧账本仍保留历史，但当日计数按新指纹另算
 *     是不必要的复杂：额度按账号，所以这里只记一份，Token 变化只更新指纹。
 *
 * 文件位置：`<libraryDir>/mineru-usage.json`，原子写，读写失败都不抛。
 * @module dsh-obsidian-knowledge-evo/library/mineru-quota
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

export const MINERU_USAGE_FILE = 'mineru-usage.json'
export const MINERU_USAGE_VERSION = 1
/** 历史保留天数（用于面板"最近几天"与排查，不影响当日计数）。 */
export const MINERU_USAGE_KEEP_DAYS = 31

function count(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function pad(value) {
  return String(value).padStart(2, '0')
}

/** 本地日期键 `YYYY-MM-DD`。额度按用户本地自然日重置（官方说明为每日额度）。 */
export function localDayKey(now = Date.now()) {
  const date = new Date(now)
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

/** 下一个本地 00:00 的 ISO 时间，面板用来显示"明日 X 点重置"。 */
export function dayResetAt(now = Date.now()) {
  const date = new Date(now)
  date.setHours(24, 0, 0, 0)
  return date.toISOString()
}

/** Token 指纹：日志/账本里只出现指纹，不出现 Token 本身。 */
export function tokenFingerprint(token) {
  const text = String(token ?? '').trim()
  if (!text) return ''
  return createHash('sha1').update(text).digest('hex').slice(0, 12)
}

/**
 * 尝试从 JWT 形态的 Token 里读出过期时间（MinerU Token 可能是 JWT，也可能不是）。
 * 不是 JWT、没有 `exp`、载荷坏掉时返回 null，界面显示"未知"。
 */
export function tokenExpiry(token) {
  const text = String(token ?? '').trim()
  const parts = text.split('.')
  if (parts.length !== 3) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
    const exp = Number(payload?.exp)
    if (!Number.isFinite(exp) || exp <= 0) return null
    return new Date(exp * 1000).toISOString()
  } catch {
    return null
  }
}

/** MinerU 官方 Token 有效期：90 天。 */
export const MINERU_TOKEN_TTL_DAYS = 90

/**
 * Token 到期视图：JWT 带 exp 就用真实到期；官方 Token 是 `sk-...` 不透明串，
 * 退回"保存时间 + 90 天"估算，并标记 estimated 让界面写清楚是估算值。
 * @returns {{at:string|null, estimated:boolean}}
 */
export function tokenExpiryView(token, setAt) {
  const exact = tokenExpiry(token)
  if (exact) return { at: exact, estimated: false }
  const saved = Date.parse(String(setAt ?? ''))
  if (Number.isFinite(saved)) {
    return { at: new Date(saved + MINERU_TOKEN_TTL_DAYS * 86400000).toISOString(), estimated: true }
  }
  return { at: null, estimated: false }
}

/** 空账本。 */
export function emptyUsage(now = Date.now()) {
  return {
    version: MINERU_USAGE_VERSION,
    day: localDayKey(now),
    pages: 0,
    files: 0,
    tokenFingerprint: '',
    updatedAt: null,
    history: [],
  }
}

/** 账本文件路径。 */
export function usagePath(libraryDir) {
  return join(String(libraryDir ?? ''), MINERU_USAGE_FILE)
}

/**
 * 读账本：文件缺失、损坏、版本不符都返回当天空账本，绝不抛。
 * 读到的是别的日期时只保留历史，当日计数归零（由 recordUsage 落盘）。
 */
export function readUsage(libraryDir, now = Date.now()) {
  const file = usagePath(libraryDir)
  if (!libraryDir || !existsSync(file)) return emptyUsage(now)
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return emptyUsage(now)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyUsage(now)
  const day = localDayKey(now)
  let history = Array.isArray(parsed.history)
    ? parsed.history
      .filter(row => row && typeof row === 'object' && typeof row.day === 'string')
      .map(row => ({ day: String(row.day), pages: count(row.pages), files: count(row.files) }))
    : []
  // 跨天：把上一个自然日的最终用量收进历史，再把当日计数归零。
  if (parsed.day && parsed.day !== day && (count(parsed.pages) > 0 || count(parsed.files) > 0)) {
    history = history.filter(row => row.day !== parsed.day)
    history.push({ day: String(parsed.day), pages: count(parsed.pages), files: count(parsed.files) })
  }
  history = history.slice(-MINERU_USAGE_KEEP_DAYS)
  return {
    version: MINERU_USAGE_VERSION,
    day,
    // 跨天：当日计数归零，但历史保留。
    pages: parsed.day === day ? count(parsed.pages) : 0,
    files: parsed.day === day ? count(parsed.files) : 0,
    tokenFingerprint: typeof parsed.tokenFingerprint === 'string' ? parsed.tokenFingerprint : '',
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    history,
  }
}

/** 原子写账本。 */
export function writeUsage(libraryDir, usage) {
  const file = usagePath(libraryDir)
  mkdirSync(libraryDir, { recursive: true })
  const tmp = file + '.tmp'
  const payload = {
    version: MINERU_USAGE_VERSION,
    day: String(usage?.day ?? localDayKey()),
    pages: count(usage?.pages),
    files: count(usage?.files),
    tokenFingerprint: String(usage?.tokenFingerprint ?? ''),
    updatedAt: new Date().toISOString(),
    history: Array.isArray(usage?.history) ? usage.history.slice(-MINERU_USAGE_KEEP_DAYS) : [],
  }
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
  return payload
}

/**
 * 记一次成功的 MinerU 解析（只在真正调用 API 并拿到结果后调用；缓存命中不记）。
 * @param {{pages:number, files?:number, token?:string, now?:number}} input
 */
export function recordUsage(libraryDir, input = {}) {
  const now = Number(input.now) || Date.now()
  const current = readUsage(libraryDir, now)
  const pages = count(input.pages)
  if (pages <= 0 && count(input.files) <= 0) return current
  const history = current.history.filter(row => row.day !== current.day)
  const next = {
    ...current,
    pages: current.pages + pages,
    files: current.files + count(input.files ?? 1),
    tokenFingerprint: tokenFingerprint(input.token) || current.tokenFingerprint,
    history,
  }
  try {
    return writeUsage(libraryDir, next)
  } catch {
    return next
  }
}

/**
 * 面板/工具用的额度视图。
 * @returns {{day:string, pages:number, files:number, limit:number, remaining:number, exhausted:boolean, resetAt:string}}
 */
export function quotaView(libraryDir, limit, now = Date.now()) {
  const usage = readUsage(libraryDir, now)
  const cap = count(limit) || 2000
  return {
    day: usage.day,
    pages: usage.pages,
    files: usage.files,
    limit: cap,
    remaining: Math.max(0, cap - usage.pages),
    exhausted: usage.pages >= cap,
    resetAt: dayResetAt(now),
    history: usage.history,
  }
}
