/**
 * 向量索引目录的元数据读写（`04Embedded-vector/` 下的 docs.jsonl 与各模型子目录）。
 *
 * 三种文件放在同一处是有意的：
 *  - `<base>/docs.jsonl`        条目清单（docId → PDF / 笔记 / citekey / 指纹），全库一份；
 *  - `<base>/<model>-<dim>/`    某个嵌入模型的索引（meta.json + chunks.jsonl + vectors.f32）。
 *
 * 每次换嵌入模型都会新开一个子目录并保留旧的，便于回退；条目清单跨模型共享。
 *
 * @module dsh-obsidian-knowledge-evo/library/index-store
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

export const DOCS_FILE = 'docs.jsonl'
export const VECTOR_FILE = 'vectors.f32'

/** 条目清单路径。 */
export function docsPath(baseDir) {
  return join(baseDir, DOCS_FILE)
}

/** 读取条目清单；文件不存在返回空数组（不抛）。 */
export function readDocs(baseDir) {
  const file = docsPath(baseDir)
  if (!existsSync(file)) return []
  const out = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const text = line.trim()
    if (!text) continue
    try {
      const row = JSON.parse(text)
      if (row && typeof row === 'object' && row.docId) out.push(row)
    } catch {
      // 单行损坏不该让整份清单不可用。
    }
  }
  return out
}

/** 原子写条目清单（tmp + rename）。 */
export function writeDocs(baseDir, docs) {
  mkdirSync(baseDir, { recursive: true })
  const file = docsPath(baseDir)
  const tmp = file + '.tmp'
  const body = (docs ?? []).filter(doc => doc && doc.docId).map(doc => JSON.stringify(doc)).join('\n')
  writeFileSync(tmp, body ? body + '\n' : '', 'utf8')
  renameSync(tmp, file)
  return file
}

/** 按 docId 合并写入；返回合并后的完整清单。 */
export function upsertDocs(baseDir, records) {
  const map = new Map(readDocs(baseDir).map(doc => [doc.docId, doc]))
  for (const record of records ?? []) {
    if (!record || !record.docId) continue
    map.set(record.docId, { ...(map.get(record.docId) ?? {}), ...record })
  }
  const merged = [...map.values()]
  writeDocs(baseDir, merged)
  return merged
}

/**
 * 镜像元数据回填：把 citekey / notePath / itemKey 等写进 **已存在** 的 docs.jsonl 条目。
 *
 * 只更新、不新增、不重嵌。用途是修好镜像后立刻让既有向量索引的检索引文指向
 * `[[笔记]]`——否则那 366 条旧记录要么永远没有 notePath，要么得整库重跑一遍。
 * @param {string} baseDir 向量根目录（04Embedded-vector）
 * @param {Object<string, object>} metadataByDocId docId → 镜像字段
 * @returns {{updated:number, missing:string[]}}
 */
export function backfillDocMetadata(baseDir, metadataByDocId) {
  const patch = metadataByDocId && typeof metadataByDocId === 'object' ? metadataByDocId : {}
  const keys = Object.keys(patch)
  if (keys.length === 0) return { updated: 0, missing: [] }
  const docs = readDocs(baseDir)
  const present = new Set()
  let updated = 0
  const next = docs.map(doc => {
    present.add(doc.docId)
    const meta = patch[doc.docId]
    if (!meta || typeof meta !== 'object') return doc
    const merged = { ...doc }
    let changed = false
    for (const key of ['itemKey', 'citekey', 'title', 'author', 'year', 'notePath', 'pdfStem']) {
      const value = meta[key]
      if (value === undefined || value === null || value === '') continue
      if (merged[key] !== value) {
        merged[key] = value
        changed = true
      }
    }
    if (changed) updated += 1
    return merged
  })
  const missing = keys.filter(docId => !present.has(docId))
  if (updated > 0) writeDocs(baseDir, next)
  return { updated, missing }
}

/** 列出所有已建好的模型索引目录（含 meta.json 的才算），按更新时间倒序。 */
export function listIndexes(baseDir) {
  if (!existsSync(baseDir)) return []
  const out = []
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(baseDir, entry.name)
    const metaFile = join(dir, 'meta.json')
    if (!existsSync(metaFile)) continue
    let meta
    try {
      meta = JSON.parse(readFileSync(metaFile, 'utf8'))
    } catch {
      continue // 坏的 meta.json 直接跳过，不影响其他索引
    }
    const vectorFile = join(dir, VECTOR_FILE)
    out.push({
      name: entry.name,
      dir,
      model: meta?.model ?? '',
      dim: Number(meta?.dim) || 0,
      count: Number(meta?.count) || 0,
      updatedAt: meta?.updatedAt ?? meta?.createdAt ?? '',
      bytes: existsSync(vectorFile) ? statSync(vectorFile).size : 0,
      hasChunks: existsSync(join(dir, 'chunks.jsonl')),
    })
  }
  return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
}

/** 当前生效的索引目录（按模型匹配，取 updatedAt 最新）。 */
export function activeIndex(baseDir, model) {
  if (!existsSync(baseDir)) return null
  let best = null
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(baseDir, entry.name)
    const metaFile = join(dir, 'meta.json')
    if (!existsSync(metaFile)) continue
    let meta
    try {
      meta = JSON.parse(readFileSync(metaFile, 'utf8'))
    } catch {
      continue
    }
    if (model && meta?.model !== model) continue
    const stamp = String(meta?.updatedAt ?? meta?.createdAt ?? '')
    if (!best || stamp > best.stamp) best = { dir, meta, stamp }
  }
  return best ? { dir: best.dir, meta: best.meta } : null
}

/**
 * 词条指纹：PDF 内容哈希 + 分块器版本 + 嵌入模型。
 * 三者任一变化就必须重新走一遍取证→分块→嵌入，否则条目可以跳过。
 */
export function indexFingerprint({ pdfSha1, chunker, model }) {
  return createHash('sha1').update([pdfSha1 ?? '', String(chunker ?? 0), model ?? ''].join('|')).digest('hex').slice(0, 20)
}
