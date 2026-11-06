/**
 * 进程内任务槽：同一时刻只允许一个同步/建索引任务。
 *
 * 为什么单独抽出来：`runSync` 在镜像有变更时要顺手跑一次索引，而它自己正占着
 * `busy='sync'`。原先直接调 `runIndex` 会被自己的 busy 挡掉（返回"已有任务在跑：
 * sync"），于是事件驱动链永远走不到建索引。这里允许一次"可重入占位"：
 * claim 返回上一个占位者，release 时恢复，外层 finally 仍然能正确清理。
 *
 * @module dsh-obsidian-knowledge-evo/library/task-slot
 */
export function createTaskSlot() {
  let kind = null
  return {
    /** 当前占位者：'sync' | 'index' | null。 */
    get busy() {
      return kind
    },
    /**
     * 占位。`reentrant:true` 允许在已有任务内部再占一个（例如 sync 内部跑 index）。
     * @returns {{ok:true, previous:string|null}|{ok:false, busy:string}}
     */
    claim(next, options = {}) {
      if (kind && options.reentrant !== true) return { ok: false, busy: kind }
      const previous = kind
      kind = String(next)
      return { ok: true, previous }
    },
    /** 释放并把占位恢复成 claim 时的上一个值。 */
    release(previous) {
      kind = previous ?? null
      return kind
    },
    /** 强制清空（进程异常后由调用方兜底）。 */
    clear() {
      kind = null
    },
  }
}
