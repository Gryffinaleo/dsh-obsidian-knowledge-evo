/**
 * OCR 队列统计的唯一口径。
 *
 * 之前面板数的是 ocr-cache 文件数，`lit_status` 数的是 docs.jsonl 里的 ocrPages，
 * 两个数对不上（54 vs 0）。这里把"已完成页 / 待处理页"统一到一处：
 *  - 已完成页 = ocr-cache 下真正拿到文本的页（排除旧版本失败留下的空文件）；
 *  - 待处理页 = docs.jsonl 的 needsOcr 之和（由提取器计算，OCR 完成的页不再计入）。
 *
 * @module dsh-obsidian-knowledge-evo/library/ocr-stats
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 与 py/doc_extract.py 的 MIN_CACHE_CHARS 对齐：小于它的缓存视为失败残留。 */
export const MIN_OCR_CACHE_CHARS = 10

function toCount(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/** 已完成的 OCR 页数：ocr-cache 下非空 `*.md` 的数量（缓存命中数）。 */
export function countOcrCachePages(libraryDir) {
  const dir = join(String(libraryDir ?? ''), 'ocr-cache')
  if (!libraryDir || !existsSync(dir)) return 0
  let total = 0
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      if (!entry.name.toLowerCase().endsWith('.md')) continue
      try {
        if (statSync(join(dir, entry.name)).size >= MIN_OCR_CACHE_CHARS) total += 1
      } catch {
        // 单个文件读不到就跳过，不拖垮整次统计
      }
    }
  } catch {
    return 0
  }
  return total
}

/**
 * 汇总 OCR 队列（面板与 lit_status 共用）。
 * @param {string} libraryDir
 * @param {Array<object>} docs docs.jsonl 里的文献记录
 * @returns {{donePages:number, pendingPages:number, pendingDocs:number, failedPages:number, givenUpPages:number}}
 */
export function ocrSummary(libraryDir, docs) {
  const list = Array.isArray(docs) ? docs : []
  let pendingPages = 0
  let pendingDocs = 0
  let failedPages = 0
  let givenUpPages = 0
  for (const doc of list) {
    const needed = toCount(doc?.needsOcr)
    pendingPages += needed
    if (needed > 0) pendingDocs += 1
    failedPages += toCount(doc?.ocrFailed)
    givenUpPages += toCount(doc?.ocrSkipped)
  }
  return {
    donePages: countOcrCachePages(libraryDir),
    pendingPages,
    pendingDocs,
    failedPages,
    givenUpPages,
  }
}
