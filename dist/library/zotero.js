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
 * 面板服务的回包在不同版本/不同宿主上可能是三种形状之一：
 *  - 裸视图 `{ items, total, ... }`（当前 dsh-zotero 的直接调用）；
 *  - 信封 `{ ok:true, value:{ items, ... } }`；
 *  - 错误信封 `{ ok:false, error:{ code, message } }`。
 * 统一成裸视图；错误信封抛成带 `code` 的 Error，避免被当成"空页"吞掉。
 * @param {unknown} result
 */
export function normalizeSearchResponse(result) {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    if (result.ok === false) {
      const detail = result.error
      const message = typeof detail === 'string'
        ? detail
        : String(detail?.message ?? detail?.code ?? 'zoteroLibrary.search 返回失败')
      const error = new Error(message)
      const code = typeof detail === 'object' && detail !== null ? detail.code : null
      if (typeof code === 'string' && code) error.code = code
      throw error
    }
    if (result.ok === true && result.value && typeof result.value === 'object') return result.value
  }
  return result
}

function asCount(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0
}

/**
 * 把服务包成 `sync.ts` 需要的窄接口。
 * `listItems({..., debug:true})` 额外回 `raw`（原始返回值）与 `ms`（耗时），
 * 供 UI 的 Zotero 诊断块判断回包形状；普通同步路径不付这个开销。
 * @returns {null | {listItems:Function, itemDetail:Function, describe:Function}}
 */
export function createZoteroReader(ctx) {
  const service = getZoteroLibrary(ctx)
  if (!service) return null
  return {
    describe: () => 'zoteroLibrary',
    async listItems({ offset = 0, limit = 100, timeoutMs = 30000, debug = false } = {}) {
      // 上游 dsh-zotero 有 `Math.min(limit, config.maxSearchResults)` 这类夹取；
      // 这里先把自己的分页参数收敛成合法正整数，别把 NaN/0 送进去。
      const safeOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0
      const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 100
      const startedAt = Date.now()
      let raw
      try {
        raw = await withSignal(signal => service.search({
          scope: { kind: 'library' },
          sort: 'dateModified',
          direction: 'desc',
          offset: safeOffset,
          limit: safeLimit,
          itemLevel: 'top',
        }, signal), timeoutMs)
      } catch (error) {
        // 诊断需要看到"到底返回了什么"，把原始值挂在错误上。
        if (debug && error && typeof error === 'object') {
          try {
            error.probe = { raw, ms: Date.now() - startedAt }
          } catch {
            // 冻结的 Error 挂不上就算了
          }
        }
        throw error
      }
      const view = normalizeSearchResponse(raw)
      const record = view && typeof view === 'object' && !Array.isArray(view) ? view : {}
      const items = Array.isArray(record.items) ? record.items : []
      return {
        items,
        total: asCount(record.total),
        nextOffset: record.nextOffset ?? null,
        ...(debug ? { raw, ms: Date.now() - startedAt } : {}),
      }
    },
    /** 条目详情：正文元数据 + 附件/笔记列表（各取第一页）。 */
    async itemDetail(ref) {
      return withSignal(signal => service.item({ ref, include: ['attachments', 'notes'] }, signal))
    },
    /**
     * 把一批条目 ref 导出成 BibTeX（走 dsh-zotero library 的 translator 导出，
     * citekey 与 Zotero/Better BibTeX 一致）。
     *
     * library 服务单次最多 `maxExportRefs` 条（默认 50），这里按批调用再合并；
     * 旧版 dsh-zotero 没有 `export` 时返回 `{unsupported:true}`，由同步流程降级
     * （跳过 bib 导出，不影响镜像）。
     *
     * @param {string[]} refs `zotero://.../item/<KEY>` 形式的条目 ref
     * @param {{batchSize?:number}} [options]
     * @returns {Promise<{unsupported:boolean, text:string, batches:number}>}
     */
    async exportBibtex(refs, options = {}) {
      if (typeof service.export !== 'function') return { unsupported: true, text: '', batches: 0 }
      const list = (Array.isArray(refs) ? refs : [])
        .map(ref => String(ref ?? '').trim())
        .filter(Boolean)
      if (list.length === 0) return { unsupported: false, text: '', batches: 0 }
      // 服务端的 maxExportRefs 是活配置（默认 50）：按 50 一批最稳，超了整批会被拒。
      const size = Math.max(1, Math.min(200, Number(options.batchSize) || 50))
      const parts = []
      let batches = 0
      for (let index = 0; index < list.length; index += size) {
        const batch = list.slice(index, index + size)
        const result = await withSignal(signal => service.export({ refs: batch, format: 'bibtex' }, signal), 180000)
        const text = typeof result?.text === 'string' ? result.text.trim() : ''
        if (text) parts.push(text)
        batches += 1
      }
      return {
        unsupported: false,
        text: parts.length > 0 ? parts.join('\n\n') + '\n' : '',
        batches,
      }
    },
    /**
     * 全部集合的 refKey → 路径（如 `['808','Clutter']`）。
     *
     * 条目详情里的 `collections` 只有名字没有父级；镜像要按 Zotero 分类落目录，
     * 必须先用 browse 递归把集合树展开。集合数量很少，整棵树缓存一次即可。
     * @returns {Promise<Map<string,string[]>>}
     */
    async listCollections() {
      if (typeof service.browse !== 'function') return new Map()
      const map = new Map()
      const queue = [null]
      let guard = 0
      while (queue.length > 0 && guard < 2000) {
        guard += 1
        const parentRef = queue.shift()
        let offset = 0
        for (;;) {
          const page = await withSignal(signal => service.browse({
            kind: 'collections',
            ...(parentRef ? { parentRef } : {}),
            offset,
            limit: 50,
          }, signal))
          const items = Array.isArray(page?.items) ? page.items : []
          for (const item of items) {
            const key = refKey(item?.ref)
            if (!key) continue
            const path = Array.isArray(item.path) && item.path.length > 0
              ? item.path.map(segment => String(segment))
              : [String(item.name || key)]
            map.set(key, path)
            if (item.ref) queue.push(item.ref)
          }
          if (page?.nextOffset === null || page?.nextOffset === undefined) break
          offset = Number(page.nextOffset) || 0
        }
      }
      return map
    },
  }
}

/** Zotero 对象 key 固定 8 位字母数字。 */
const ZOTERO_KEY = /^[A-Za-z0-9]{8}$/

/**
 * 从 `zotero://user/0/item/<KEY>`（或 attachment/collection ref）里取 KEY。
 *
 * Zotero 10+ 会在 ref 末尾追加 `?server=<Zotero-Server-ID>`，可能还有 `#锚点`。
 * 这些不是 key 的一部分：带进 `storage/<key>` 查找会永远 ENOENT，镜像于是把
 * 每一篇都判成"没有 PDF 附件"——这正是"同步 0 篇、向量化却有 366 篇"的根因。
 * 非法形状返回空串，由调用方按"取不到 key"处理。
 */
export function refKey(ref) {
  const text = String(ref ?? '').trim()
  if (!text) return ''
  const path = text.split('#')[0].split('?')[0]
  const at = path.lastIndexOf('/')
  const key = at >= 0 ? path.slice(at + 1) : path
  return ZOTERO_KEY.test(key) ? key : ''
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
