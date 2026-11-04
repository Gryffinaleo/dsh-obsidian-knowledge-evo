/**
 * 读取 Zotero 文献库的窄适配层。
 *
 * 数据只通过 `ctx.zoteroLibrary` 服务获取（dsh-zotero 的 library 组件）。
 * 这里刻意做成**可选依赖**：那个组件没启用时，本插件不能因此拒绝加载——
 * 索引与检索只依赖 `storage/` 下的文件，没有服务也能用；只有镜像同步需要它。
 *
 * 服务在调用时才解析，而不是在 apply 时抓一次引用：插件加载顺序不保证，
 * 晚到的服务也能在之后某次 `lit_sync` 里被用到。
 *
 * @module dsh-obsidian-knowledge-evo/library/zotero
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export const MISSING_SERVICE_HINT = '需要启用 dsh-zotero 的 library 组件（插件管理器 → dsh-zotero → 组件 library），'
  + '因为整理文献镜像必须读 Zotero 的条目元数据与集合结构。仅做向量检索不需要它。'

/** 取服务实例；没有就返回 null。`ctx.get` 是 Cordis 的安全取值方式。 */
export function getZoteroLibrary(ctx) {
  if (!ctx) return null
  try {
    const service = typeof ctx.get === 'function' ? ctx.get('zoteroLibrary') : ctx.zoteroLibrary
    return service ?? null
  } catch {
    return null
  }
}

function withSignal(promiseFactory, timeoutMs = 30000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  return Promise.resolve(promiseFactory(controller.signal)).finally(() => clearTimeout(timer))
}

/**
 * 把服务包成 `sync.ts` 需要的窄接口。
 * @returns {null | {listItems:Function, itemDetail:Function, describe:Function}}
 */
export function createZoteroReader(ctx) {
  const service = getZoteroLibrary(ctx)
  if (!service) return null
  return {
    describe: () => 'zoteroLibrary',
    async listItems({ offset = 0, limit = 100 } = {}) {
      const result = await withSignal(signal => service.search({
        scope: { kind: 'library' },
        sort: 'dateModified',
        direction: 'desc',
        offset,
        limit,
        itemLevel: 'top',
      }, signal))
      return {
        items: result?.items ?? [],
        total: Number(result?.total) || 0,
        nextOffset: result?.nextOffset ?? null,
      }
    },
    /** 条目详情：正文元数据 + 附件/笔记列表（各取第一页）。 */
    async itemDetail(ref) {
      return withSignal(signal => service.item({ ref, include: ['attachments', 'notes'] }, signal))
    },
  }
}

/** 从 `zotero://user/0/item/<KEY>` 或 attachment ref 里取 KEY。 */
export function refKey(ref) {
  const text = String(ref ?? '')
  const at = text.lastIndexOf('/')
  return at >= 0 ? text.slice(at + 1) : ''
}

/** 列出某附件 key 的 storage 目录里的文件（只读目录，不动数据库）。 */
export function storageFiles(dataDir, key) {
  if (!dataDir || !key) return []
  const dir = join(dataDir, 'storage', key)
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name)
  } catch {
    return []
  }
}

/** 附件 key 对应目录里第一个可用的 PDF 文件名（找不到返回空串）。 */
export function pdfInStorage(dataDir, key) {
  const files = storageFiles(dataDir, key)
  const pdf = files.find(name => /\.pdf$/i.test(name))
  return pdf ?? ''
}
