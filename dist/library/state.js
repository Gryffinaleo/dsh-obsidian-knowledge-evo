/**
 * 文献同步状态机与条目镜像清单的持久化。
 *
 * 运行时目录由调用方传入（形如 `E:\Obsidian-Database\.dsh\runtime\library`），
 * 本模块只负责读写 `library-state.json`，不推导 vault 路径，也不接触 Obsidian 库。
 *
 * 约定：
 *  - 暂停期间只累计 `pendingEvents`，一次运行真正要处理多少变更由 watch.ts 的防抖窗口汇总；
 *  - `docs` 以 **主附件 key**（storage 目录名，也就是 docs.jsonl 的 docId）为键，
 *    记录 `itemKey`、已镜像的文件、指纹与索引状态；条目换了主附件时键会变，
 *    靠 `itemKey` 仍能找回上一条记录；
 *  - 写入必须是原子的（先写 `.tmp` 再 rename），避免进程中断留下半个 JSON。
 *
 * 纯函数（`markEvent`、`describeState`）不做 IO，便于单测。
 * @module dsh-obsidian-knowledge-evo/library/state
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 状态文件格式版本；版本不符时按"没有状态"处理，避免拿旧结构误判。 */
export const STATE_VERSION = 1

/** 状态文件路径：`<libraryDir>/library-state.json`（目录由调用方运行时传入）。 */
export function statePath(libraryDir) {
  return join(String(libraryDir ?? ''), 'library-state.json')
}

/** 全新状态对象：首次运行、文件损坏、版本不符都从这里起步。 */
export function emptyState() {
  return {
    version: STATE_VERSION,
    paused: false,
    pausedAt: null,
    pendingEvents: 0,
    lastEventAt: null,
    lastRunAt: null,
    lastRunResult: null,
    docs: {},
  }
}

/**
 * 把读到的任意值收敛成合法状态；缺字段补默认值，结构不对整体判为无效。
 * @param {unknown} value
 */
function normalizeState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return emptyState()
  if (value.version !== STATE_VERSION) return emptyState()
  const base = emptyState()
  const pending = Number(value.pendingEvents)
  return {
    ...base,
    ...value,
    version: STATE_VERSION,
    paused: Boolean(value.paused),
    pausedAt: typeof value.pausedAt === 'string' ? value.pausedAt : null,
    pendingEvents: Number.isFinite(pending) && pending > 0 ? Math.floor(pending) : 0,
    lastEventAt: typeof value.lastEventAt === 'string' ? value.lastEventAt : null,
    lastRunAt: typeof value.lastRunAt === 'string' ? value.lastRunAt : null,
    lastRunResult: value.lastRunResult && typeof value.lastRunResult === 'object' ? value.lastRunResult : null,
    docs: value.docs && typeof value.docs === 'object' && !Array.isArray(value.docs) ? value.docs : {},
  }
}

/**
 * 读状态：文件不存在、JSON 损坏或版本不符时一律返回 `emptyState()`，绝不抛异常。
 * 调用方因此不需要为"首次运行"写特殊分支。
 */
export function readState(libraryDir) {
  const file = statePath(libraryDir)
  if (!existsSync(file)) return emptyState()
  let parsed
  try {
    // 读文件也放在 try 里：路径恰好是目录、权限异常等同样退回默认状态。
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return emptyState()
  }
  return normalizeState(parsed)
}

/**
 * 原子写状态：先写 `<file>.tmp`，再 rename 覆盖正式文件，返回写入路径。
 * 不用直接 writeFile，避免宿主进程在写入中途退出留下截断的 JSON。
 */
export function writeState(libraryDir, state) {
  const file = statePath(libraryDir)
  const tmp = file + '.tmp'
  const payload = { ...(state && typeof state === 'object' ? state : emptyState()), version: STATE_VERSION }
  try {
    mkdirSync(libraryDir, { recursive: true })
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    renameSync(tmp, file)
  } catch (err) {
    // 失败时清掉半成品，别把 .tmp 留给下次运行。
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      // 清理失败不掩盖原始错误
    }
    throw err
  }
  return file
}

/** 顶层字段直接覆盖；patch 里带 docs 时按 docId 逐条浅合并。 */
function mergeState(current, patch) {
  const base = current && typeof current === 'object' ? current : emptyState()
  const p = patch && typeof patch === 'object' ? patch : {}
  const next = { ...base, ...p }
  if (p.docs && typeof p.docs === 'object' && !Array.isArray(p.docs)) {
    const docs = { ...(base.docs && typeof base.docs === 'object' ? base.docs : {}) }
    for (const [docId, docPatch] of Object.entries(p.docs)) {
      if (!docPatch || typeof docPatch !== 'object') continue
      const old = docs[docId]
      docs[docId] = { ...(old && typeof old === 'object' ? old : {}), ...docPatch }
    }
    next.docs = docs
  }
  next.version = STATE_VERSION
  return next
}

/**
 * 读-改-写：顶层字段浅合并，docs 按 docId 逐条浅合并（不会整体替换掉其他 docId）。
 * @returns {object} 合并后的新状态（同时已落盘）
 */
export function updateState(libraryDir, patch) {
  const next = mergeState(readState(libraryDir), patch)
  writeState(libraryDir, next)
  return next
}

/**
 * 用一份完整清单替换 `docs`（整表替换，会删掉清单里没有的键）。
 *
 * 只给"全库镜像"用：条目换主附件时键会变，增量合并不删旧键会留下永远回收
 * 不掉的影子记录。写入仍然是原子的。
 * @returns {object} 写入后的新状态
 */
export function writeDocsMap(libraryDir, docs) {
  const current = readState(libraryDir)
  const next = {
    ...current,
    docs: docs && typeof docs === 'object' && !Array.isArray(docs) ? docs : {},
    version: STATE_VERSION,
  }
  writeState(libraryDir, next)
  return next
}

/**
 * 记一次"观察到变更"：更新 `lastEventAt`；暂停期间再累计 `pendingEvents`。
 * 不修改入参，返回新对象。
 */
export function markEvent(state, at) {
  const base = state && typeof state === 'object' ? state : emptyState()
  const stamp = at ?? new Date().toISOString()
  const pending = Number(base.pendingEvents)
  return {
    ...base,
    lastEventAt: stamp,
    // 未暂停时只更新时间戳，保留 pendingEvents 原值（正常应为 0）。
    pendingEvents: base.paused ? (Number.isFinite(pending) && pending > 0 ? Math.floor(pending) : 0) + 1 : Number.isFinite(pending) && pending > 0 ? Math.floor(pending) : 0,
  }
}

/** 中文一句话描述当前状态，供面板/日志展示。 */
export function describeState(state) {
  const s = state && typeof state === 'object' ? state : emptyState()
  if (s.paused) {
    const pending = Number(s.pendingEvents)
    const n = Number.isFinite(pending) && pending > 0 ? Math.floor(pending) : 0
    return `已暂停自动同步（待处理 ${n} 次变更；正在跑的建索引不受影响，停止它请用『停止当前任务』）`
  }
  if (s.interrupted && typeof s.interrupted === 'object') {
    return `自动同步已开启（上次任务被停止，可续跑）`
  }
  if (s.lastRunAt) return `自动同步已开启，上次同步 ${s.lastRunAt}`
  return '自动同步已开启，尚未同步'
}
