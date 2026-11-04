/**
 * Zotero → Obsidian 文献镜像。
 *
 * 每篇文献产出一个主笔记，笔记里只有 **受管区块** 由插件维护：
 *
 *   <!-- ls:begin -->
 *   …元数据 / 摘要 / 图片 / 补充材料…   ← 插件每次同步重写这一段
 *   <!-- ls:end -->
 *
 * 区块之外的内容（用户写的读书笔记、问题、批注）永远不会被覆盖；文件已存在时
 * frontmatter 也不再改写。重命名只移动文件，删除只移动进 `.trash/`，不做硬删除。
 *
 * 落位规则全部来自 `naming.ts`（Attanger 文件名、figures/、Supplementary/），
 * 本模块只负责"读元数据 → 决定写什么 → 原子写入 + 记账"。
 *
 * @module dsh-obsidian-knowledge-evo/library/sync
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  ZONES,
  figurePath,
  isPdf,
  isTextDoc,
  isVideo,
  notePath,
  planItemLayout,
  stemName,
  supplementaryPath,
} from './naming.js'
import { ensureRuntime, runJson, runtimePaths, scriptPath } from './pipeline.js'
import { pdfInStorage, refKey, storageFiles } from './zotero.js'

export const MANAGED_BEGIN = '<!-- ls:begin -->'
export const MANAGED_END = '<!-- ls:end -->'
export const TRASH_DIR = '.trash'

/** Better BibTeX 把 citekey 放在条目的 extra 里：`Citation Key: foo2025`。 */
export function parseCitekey(extra) {
  // 半角与全角冒号都认：手动补 citekey 时很容易打成中文冒号。
  const match = /citation\s*key\s*[:：]\s*([^\s,;，；]+)/i.exec(String(extra ?? ''))
  return match ? match[1] : ''
}

/** 图书类进 01Knowledge，其余进 02Literature。 */
export function zoneForItemType(itemType) {
  const type = String(itemType ?? '').toLowerCase()
  if (type === 'book' || type === 'booksection' || type === 'thesis' || type === 'manuscript') return 'knowledge'
  return 'literature'
}

/** 作者列表：优先 `lastName, firstName`，退化为单个 name 字段。 */
export function authorsOf(creators) {
  const list = Array.isArray(creators) ? creators : []
  const names = list
    .filter(creator => creator && (creator.lastName || creator.name))
    .map(creator => {
      if (creator.lastName && creator.firstName) return creator.lastName + ', ' + creator.firstName
      return creator.lastName || creator.name
    })
  return names
}

/** YAML frontmatter；只在新建笔记时写。 */
export function noteFrontmatter(fields) {
  const line = (key, value) => (value === undefined || value === null || value === '' ? null : key + ': ' + JSON.stringify(String(value)))
  const rows = [
    '---',
    line('title', fields.title),
    line('author', (fields.authors ?? []).join('; ')),
    line('year', fields.year),
    line('venue', fields.venue),
    line('doi', fields.doi),
    line('citekey', fields.citekey),
    line('zotero', fields.zoteroRef),
    Array.isArray(fields.tags) && fields.tags.length ? 'tags: ' + JSON.stringify(fields.tags) : null,
    '---',
  ].filter(Boolean)
  return rows.join('\n')
}

/** 受管区块正文：元数据 + 摘要 + 图片 + 补充材料，空章节自动省略。 */
export function managedSection(fields) {
  const rows = ['## 元数据', '']
  const push = (label, value) => {
    if (value === undefined || value === null || value === '') return
    rows.push('- ' + label + '：' + value)
  }
  push('类型', fields.itemType)
  push('作者', (fields.authors ?? []).join('；'))
  push('年份', fields.year)
  push('来源', fields.venue)
  if (fields.doi) rows.push('- DOI：[' + fields.doi + '](https://doi.org/' + fields.doi + ')')
  if (fields.citekey) rows.push('- 引用：[@' + fields.citekey + ']')
  if (fields.zoteroRef) push('Zotero', fields.zoteroRef)
  if (fields.tags?.length) push('标签', fields.tags.join('、'))

  const blocks = [rows.join('\n')]
  if (fields.abstract) blocks.push(['## 摘要', '', String(fields.abstract).trim()].join('\n'))
  if (fields.figures?.length) {
    const lines = ['## 图片', '']
    for (const figure of fields.figures) {
      const label = '第 ' + figure.page + ' 页 ' + (figure.kind === 'table' ? '表' : figure.kind === 'formula' ? '公式' : '图') + ' ' + figure.index
      lines.push('- ![[' + figure.rel + ']] ' + label + (figure.caption ? '：' + String(figure.caption).replace(/\s+/g, ' ').trim() : ''))
    }
    blocks.push(lines.join('\n'))
  }
  if (fields.supplementary?.length) {
    const lines = ['## 补充材料', '']
    for (const item of fields.supplementary) lines.push('- [[' + item.rel + ']]')
    blocks.push(lines.join('\n'))
  }
  return blocks.join('\n\n')
}

/** 把受管区块换掉；文件里没有区块时追加到末尾。区块外的内容原样保留。 */
export function mergeManaged(existing, section) {
  const block = MANAGED_BEGIN + '\n' + section.trim() + '\n' + MANAGED_END
  const text = String(existing ?? '')
  const start = text.indexOf(MANAGED_BEGIN)
  const end = text.indexOf(MANAGED_END)
  if (start >= 0 && end > start) {
    return { content: text.slice(0, start) + block + text.slice(end + MANAGED_END.length), changed: text.slice(start, end + MANAGED_END.length) !== block }
  }
  const trimmed = text.replace(/\s+$/, '')
  return { content: trimmed ? trimmed + '\n\n' + block + '\n' : block + '\n', changed: true }
}

/** 新建笔记的完整内容：frontmatter + 标题 + 受管区块 + 一段留白给用户写。 */
export function renderNote(fields, stem) {
  const parts = [noteFrontmatter(fields), '# ' + stem, MANAGED_BEGIN + '\n' + managedSection(fields).trim() + '\n' + MANAGED_END, '## 笔记\n']
  return parts.filter(part => part && String(part).trim()).join('\n\n') + '\n'
}

/** 补充材料 PDF 的页面文本渲染成 Markdown（不跑 OCR：补充材料按原文文本层取）。 */
export function renderPagesMarkdown(title, pages) {
  const rows = ['# ' + title, '']
  for (const page of pages ?? []) {
    const text = String(page.text ?? '').trim()
    if (!text) continue
    rows.push('## 第 ' + page.page + ' 页', '', text, '')
  }
  return rows.join('\n')
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
  return dir
}

function readIfExists(file) {
  return existsSync(file) ? readFileSync(file, 'utf8') : null
}

function writeAtomic(file, content) {
  ensureDir(dirname(file))
  const tmp = file + '.tmp'
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, file)
  return file
}

/** 移动文件到 `.trash/<时间戳>/<相对路径>`，跨盘失败时退回复制后删除。 */
export function moveToTrash(vault, relPath, stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')) {
  const source = join(vault, relPath)
  if (!existsSync(source)) return null
  const target = join(vault, TRASH_DIR, stamp, relPath)
  ensureDir(dirname(target))
  try {
    renameSync(source, target)
  } catch {
    copyFileSync(source, target)
    rmSync(source, { force: true })
  }
  return relPath
}

/** 受管区块里记录的文件清单（重命名/删除时用来回收）。 */
export function recordFiles(record) {
  const files = []
  if (record?.notePath) files.push(record.notePath)
  for (const item of record?.figures ?? []) if (item.rel) files.push(item.rel)
  for (const item of record?.supplementary ?? []) if (item.rel) files.push(item.rel)
  return files
}

/**
 * 镜像一篇文献。返回写进 state.docs 的记录；不负责索引（调用方拿 doc 去 buildIndex）。
 */
export async function mirrorItem(input) {
  const { detail, settings, vault, pythonExe, force = false, previous = null, dryRun = false, logger } = input
  const docId = refKey(detail?.ref)
  if (!docId) throw new Error('条目 ref 里取不到 key')
  const zoteroDataDir = settings.zoteroDataDir
  const itemType = detail.itemType ?? ''
  const zone = zoneForItemType(itemType)
  const authors = authorsOf(detail.creators)
  const fields = {
    title: detail.title ?? '',
    authors,
    year: detail.year ?? '',
    venue: detail.venue ?? '',
    doi: detail.doi ?? '',
    url: detail.url ?? '',
    citekey: parseCitekey(detail.extra),
    zoteroRef: detail.ref,
    itemType,
    tags: Array.isArray(detail.tags) ? detail.tags : [],
    abstract: detail.abstract ?? '',
  }

  // 主 PDF：优先 bestAttachment 的 key，其次在 attachments 里逐个试 storage 目录。
  const candidates = []
  const bestKey = refKey(detail.bestAttachment?.ref)
  if (bestKey) candidates.push(bestKey)
  for (const row of detail.attachments?.items ?? []) {
    const key = refKey(row.ref)
    if (key && !candidates.includes(key)) candidates.push(key)
  }
  let mainKey = ''
  let mainFile = ''
  for (const key of candidates) {
    const file = pdfInStorage(zoteroDataDir, key)
    if (file) {
      mainKey = key
      mainFile = file
      break
    }
  }
  if (!mainFile) {
    return { docId, skipped: true, reason: '没有可用的 PDF 附件', ...fields }
  }

  const attachments = storageFiles(zoteroDataDir, mainKey).map(fileName => ({ fileName }))
  const plan = planItemLayout({ attachments })
  const noteStem = plan.mainStem || stemName(mainFile)
  const noteRel = notePath({ zone, noteStem })
  const figuresDirRel = [ZONES[zone], 'figures', noteStem].join('/')

  // 重命名：旧路径还在、新路径不同 → 移到 .trash 之外的原位改名。
  let moved = null
  if (previous?.notePath && previous.notePath !== noteRel) {
    const oldAbs = join(vault, previous.notePath)
    if (existsSync(oldAbs) && !existsSync(join(vault, noteRel)) && !dryRun) {
      ensureDir(dirname(join(vault, noteRel)))
      renameSync(oldAbs, join(vault, noteRel))
      moved = { from: previous.notePath, to: noteRel }
    }
  }

  // 图片：已抽过就复用，除非强制重抽。
  let figures = Array.isArray(previous?.figures) ? previous.figures : []
  if (!figures.length || force) {
    if (dryRun) {
      figures = []
    } else {
      const outDirAbs = join(vault, figuresDirRel)
      ensureDir(outDirAbs)
      const result = await runJson(pythonExe, scriptPath('figures.py'), [
        '--pdf', join(zoteroDataDir, 'storage', mainKey, mainFile),
        '--out-dir', outDirAbs,
        '--dpi', String(settings.ocrDpi ?? 150),
        '--fallback-page',
        ...(settings.layoutModelPath ? ['--layout-model', settings.layoutModelPath] : []),
      ], { timeoutMs: 30 * 60 * 1000 })
      figures = (result.figures ?? []).map(figure => ({
        rel: figurePath({ zone, noteStem, file: figure.file }),
        page: Number(figure.page) || 0,
        index: Number(figure.index) || 0,
        kind: figure.kind ?? 'figure',
        caption: figure.caption ?? '',
        source: figure.source ?? '',
      }))
    }
  }

  // 补充材料：文本类原样复制；PDF 抽文本层渲染成 Markdown；视频完全跳过。再没有别的类型。
  const supplementary = []
  for (const entry of plan.supplementary) {
    if (isVideo(entry.fileName)) continue
    const sourceAbs = join(zoteroDataDir, 'storage', mainKey, entry.fileName)
    if (!existsSync(sourceAbs)) continue
    if (isTextDoc(entry.fileName)) {
      const rel = supplementaryPath(entry.name)
      if (!dryRun && (!existsSync(join(vault, rel)) || force)) {
        ensureDir(dirname(join(vault, rel)))
        copyFileSync(sourceAbs, join(vault, rel))
      }
      supplementary.push({ rel, kind: 'copy', source: entry.fileName })
    } else if (isPdf(entry.fileName)) {
      const rel = supplementaryPath(entry.name.replace(/\.pdf$/i, '.md'))
      if (!dryRun && (!existsSync(join(vault, rel)) || force)) {
        const runtime = ensureRuntime(runtimePaths({ LIBRARY: join(vault, '.dsh', 'runtime', 'library'), VAULT: vault }))
        const pagesFile = join(runtime.pages, docId + '.supp' + entry.num + '.jsonl')
        const extracted = await runJson(pythonExe, scriptPath('doc_extract.py'), [
          '--pdf', sourceAbs,
          '--doc-id', docId + '-supp' + entry.num,
          '--out', pagesFile,
          '--no-ocr',
        ], { timeoutMs: 30 * 60 * 1000 })
        const pages = existsSync(pagesFile)
          ? readFileSync(pagesFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
          : []
        writeAtomic(join(vault, rel), renderPagesMarkdown(stemName(entry.name), pages))
        if (logger && extracted?.needsOcr > 0) {
          logger.warn?.('[library] 补充材料 ' + entry.fileName + ' 有 ' + extracted.needsOcr + ' 页没有文本层（补充材料不跑 OCR）')
        }
      }
      supplementary.push({ rel, kind: 'parse', source: entry.fileName })
    }
  }

  fields.figures = figures
  fields.supplementary = supplementary
  const section = managedSection(fields)
  const noteAbs = join(vault, noteRel)
  const existing = readIfExists(noteAbs)
  const merged = existing === null ? { content: renderNote(fields, noteStem), changed: true } : mergeManaged(existing, section)
  let noteWritten = false
  if (!dryRun && merged.changed) {
    writeAtomic(noteAbs, merged.content)
    noteWritten = true
  }

  return {
    docId,
    ...fields,
    notePath: noteRel,
    noteStem,
    zone,
    mainKey,
    pdfPath: join(zoteroDataDir, 'storage', mainKey, mainFile),
    pdfStem: stemName(mainFile),
    figures,
    supplementary,
    moved,
    noteWritten,
    skipped: false,
    mirroredAt: new Date().toISOString(),
  }
}

/**
 * 全库镜像：逐条比对、写入、回收已消失的条目。
 * @returns {Promise<object>} 统计
 */
export async function syncLibrary(input) {
  const { reader, settings, vault, state, libraryDir, pythonExe, onProgress, shouldStop, logger, dryRun = false, force = false, writeState } = input
  const started = Date.now()
  const summary = { total: 0, mirrored: 0, unchanged: 0, skipped: 0, trashed: 0, failed: 0, errors: [], docs: {}, seconds: 0 }
  const live = new Set()
  let offset = 0
  const PAGE = 100

  for (;;) {
    if (typeof shouldStop === 'function' && shouldStop()) {
      summary.stopped = true
      break
    }
    const page = await reader.listItems({ offset, limit: PAGE })
    summary.total = Math.max(summary.total, page.total || 0)
    if (!page.items.length) break
    for (const row of page.items) {
      if (typeof shouldStop === 'function' && shouldStop()) break
      const docId = refKey(row.ref)
      if (!docId) continue
      live.add(docId)
      try {
        const previous = state.docs?.[docId] ?? null
        const detail = await reader.itemDetail(row.ref)
        const record = await mirrorItem({ detail, settings, vault, pythonExe, force, previous, dryRun, logger })
        if (record.skipped) {
          summary.skipped += 1
        } else if (record.noteWritten || record.moved || !previous) {
          summary.mirrored += 1
        } else {
          summary.unchanged += 1
        }
        summary.docs[docId] = {
          ...(previous ?? {}),
          citekey: record.citekey ?? previous?.citekey ?? '',
          title: record.title ?? previous?.title ?? '',
          author: (record.authors ?? []).join('; ') || previous?.author || '',
          year: record.year ?? previous?.year ?? '',
          mainPdf: record.pdfPath ?? previous?.mainPdf ?? '',
          notePath: record.notePath ?? previous?.notePath ?? '',
          figures: record.figures ?? previous?.figures ?? [],
          supplementary: record.supplementary ?? previous?.supplementary ?? [],
          updatedAt: new Date().toISOString(),
          reason: record.reason ?? '',
        }
        if (typeof onProgress === 'function') onProgress({ docId, phase: record.skipped ? 'skip' : 'mirror', notePath: record.notePath ?? '' })
      } catch (error) {
        summary.failed += 1
        summary.errors.push({ docId, error: String(error?.message || error) })
        if (logger) logger.warn?.('[library] 镜像失败 ' + docId + '：' + String(error?.message || error))
      }
    }
    if (page.nextOffset === null || page.nextOffset === undefined) break
    offset = page.nextOffset
  }

  // 回收：状态里有、这次全库扫描没再出现的条目。
  for (const [docId, record] of Object.entries(state.docs ?? {})) {
    if (live.has(docId)) continue
    if (typeof shouldStop === 'function' && shouldStop()) break
    for (const rel of recordFiles(record)) {
      if (dryRun) continue
      if (moveToTrash(vault, rel)) summary.trashed += 1
    }
    if (!dryRun && typeof writeState === 'function') {
      const next = { ...(state.docs ?? {}) }
      delete next[docId]
      writeState(libraryDir, { ...state, docs: next })
    }
  }

  summary.seconds = Math.round((Date.now() - started) / 1000)
  summary.ok = summary.failed === 0
  return summary
}
