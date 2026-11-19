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
import { createHash } from 'node:crypto'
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
import { mergeStatusBlock, renderIndexStatus } from './note-status.js'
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

/** 03Reference 下由插件维护的 BibTeX 文件；其它 `*.bib` 一律不碰。 */
export const BIB_FILENAME = 'library.bib'
/** dsh-zotero library 服务单次导出的 ref 上限（默认 maxExportRefs=50）。 */
export const BIB_MAX_REFS_PER_CALL = 50

/**
 * 条目指纹：引用集 + citekey/标题/年份/来源/类型。用来判断"这轮同步要不要
 * 重新导出 bib"，避免每个文件事件都跑一遍 translator 导出。
 * @param {Array<object|string>} rows 条目行，或已经拼好的指纹字符串
 * @returns {string} sha1
 */
export function bibRefsFingerprint(rows) {
  const list = (Array.isArray(rows) ? rows : [])
    .map(row => {
      if (typeof row === 'string') return row
      if (!row || typeof row !== 'object') return ''
      return [row.ref, row.citekey, row.title, row.year, row.venue, row.itemType]
        .map(value => String(value ?? '').trim())
        .join('|')
    })
    .filter(Boolean)
    .sort()
  return createHash('sha1').update(list.join('\n')).digest('hex')
}

/** 合并分批导出的 BibTeX 正文（批与批之间空一行）。 */
export function mergeBibBatches(texts) {
  const parts = (Array.isArray(texts) ? texts : [])
    .map(text => String(text ?? '').trim())
    .filter(Boolean)
  return parts.length > 0 ? parts.join('\n\n') + '\n' : ''
}

/** 一段 BibTeX 正文里的条目键集合（`@article{key,`）。 */
export function bibEntryKeys(text) {
  const keys = new Set()
  const pattern = /^[ \t]*@[A-Za-z]+[ \t]*\{[ \t]*([^,\s{}]+)[ \t]*,/gm
  let match
  while ((match = pattern.exec(String(text ?? ''))) !== null) keys.add(match[1])
  return keys
}

/**
 * 原子写 `03Reference/library.bib`：内容没变就不动 mtime。
 * @returns {{path:string, changed:boolean, entries:number, bytes:number}}
 */
export function writeBibtexToVault(vault, text) {
  const body = String(text ?? '')
  const relPath = '03Reference/' + BIB_FILENAME
  const abs = join(vault, relPath)
  const entries = bibEntryKeys(body).size
  const bytes = Buffer.byteLength(body, 'utf8')
  let previous = null
  try {
    previous = readIfExists(abs)
  } catch {
    previous = null
  }
  if (previous === body) return { path: relPath, changed: false, entries, bytes }
  mkdirSync(dirname(abs), { recursive: true })
  const tmp = abs + '.tmp'
  writeFileSync(tmp, body, 'utf8')
  renameSync(tmp, abs)
  return { path: relPath, changed: true, entries, bytes }
}

/**
 * 导出并写入 `03Reference/library.bib`（同步流程末尾调用）。
 *
 * 失败只返回 `{ok:false, skipped, error}`，绝不抛：bib 是附加产物，不能把镜像
 * 同步连坐成失败。指纹未变且文件在时直接跳过（除非 force）。
 *
 * @param {{reader:object, vault:string, refs:string[], fingerprint:string, previous?:object, force?:boolean, docs?:object, logger?:object, now?:Date}} input
 * @returns {Promise<object>} 供 state.bib / 面板展示的摘要
 */
export async function syncBibtex(input) {
  const { reader, vault, refs, fingerprint, previous, force = false, docs = {}, logger, now = new Date() } = input
  const relPath = '03Reference/' + BIB_FILENAME
  const list = (Array.isArray(refs) ? refs : []).filter(ref => typeof ref === 'string' && ref.trim())
  const prev = previous && typeof previous === 'object' ? previous : {}
  const abs = join(vault, relPath)
  const existing = (() => {
    try {
      return readIfExists(abs)
    } catch {
      return null
    }
  })()
  if (!force && existing !== null && prev.refsHash === fingerprint && Number(prev.entries) > 0) {
    // 跳过导出也把"多少篇笔记还没有 citekey"算出来：这个提醒不能因为跳过就消失。
    const unchangedDocs = Object.values(docs ?? {})
    return {
      ok: true,
      path: relPath,
      entries: Number(prev.entries),
      refs: list.length,
      bytes: Number(prev.bytes) || Buffer.byteLength(existing, 'utf8'),
      refsHash: fingerprint,
      updatedAt: prev.updatedAt ?? '',
      missingCites: Number(prev.missingCites) || 0,
      notesWithoutCitekey: unchangedDocs.filter(record => !String(record?.citekey ?? '').trim()).length,
      skipped: 'unchanged',
    }
  }
  if (!reader || typeof reader.exportBibtex !== 'function') {
    return { ok: false, path: relPath, refs: list.length, skipped: 'unsupported', error: '当前 dsh-zotero 版本不提供 BibTeX 导出' }
  }
  if (list.length === 0) {
    return { ok: false, path: relPath, refs: 0, skipped: 'empty', error: '没有可导出的条目' }
  }
  let exported
  try {
    exported = await reader.exportBibtex(list, { batchSize: BIB_MAX_REFS_PER_CALL })
  } catch (error) {
    const message = String(error?.message || error)
    if (logger) logger.warn?.('[library] BibTeX 导出失败：' + message)
    return { ok: false, path: relPath, refs: list.length, skipped: 'error', error: message }
  }
  if (exported?.unsupported) {
    return { ok: false, path: relPath, refs: list.length, skipped: 'unsupported', error: '当前 dsh-zotero 版本不提供 BibTeX 导出' }
  }
  const text = mergeBibBatches([exported?.text])
  if (!text) {
    return { ok: false, path: relPath, refs: list.length, skipped: 'empty', error: 'BibTeX 导出结果为空' }
  }
  const keys = bibEntryKeys(text)
  // 笔记里已有 citekey 但 bib 里找不到：多半是没装/没启用 Better BibTeX，
  // 键由 Zotero 现场生成。只报数量提醒，不阻断。
  const docsList = Object.values(docs ?? {})
  const citekeys = new Set(docsList
    .map(record => String(record?.citekey ?? '').trim())
    .filter(Boolean))
  let missingCites = 0
  for (const key of citekeys) if (!keys.has(key)) missingCites += 1
  // 反过来：笔记本身还没有 citekey（镜像时 extra 里没有 Citation Key）。
  // 这种条目仍会出现在 bib 里（Zotero 现场生成键），但正文里写不出 [@citekey]。
  const notesWithoutCitekey = docsList.filter(record => !String(record?.citekey ?? '').trim()).length
  const header = [
    '% BibTeX 由 dsh-obsidian-knowledge-evo 从 Zotero 自动导出，请勿手工编辑。',
    '% ' + now.toISOString() + ' · ' + keys.size + ' 条 · refs ' + list.length,
    '',
  ].join('\n')
  try {
    const written = writeBibtexToVault(vault, header + text)
    return {
      ok: true,
      path: relPath,
      entries: written.entries,
      refs: list.length,
      bytes: written.bytes,
      refsHash: fingerprint,
      updatedAt: now.toISOString(),
      batches: Number(exported?.batches) || 0,
      missingCites,
      notesWithoutCitekey,
      changed: written.changed,
    }
  } catch (error) {
    const message = String(error?.message || error)
    if (logger) logger.warn?.('[library] BibTeX 写入失败：' + message)
    return { ok: false, path: relPath, refs: list.length, skipped: 'io', error: message }
  }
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
    Array.isArray(fields.collections) && fields.collections.length ? 'collections: ' + JSON.stringify(fields.collections) : null,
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
  push('分类', (fields.collections ?? []).join('；'))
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
      const kindLabel = figure.kind === 'table' ? '表' : figure.kind === 'formula' ? '公式' : '图'
      const label = figure.source === 'page-figure'
        ? '第 ' + figure.page + ' 页 图版（整页图）'
        : '第 ' + figure.page + ' 页 ' + kindLabel + ' ' + figure.index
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
/**
 * figures.py 的命令行参数。
 *
 * `--fallback-page` 只对"需要整页图"的库打开：扫描版 PDF 没有内嵌图片，开了它
 * 等于每页存一张 150dpi 整页 PNG（371 篇能到 GB 级、单篇镜像从秒级拖到分钟级）。
 * 抽出来单独导出，便于单测这个开关，不用真的跑 python。
 */
export function figureCommand(settings, pdfAbs, outDirAbs, opts = {}) {
  const safe = settings && typeof settings === 'object' ? settings : {}
  const pages = Array.isArray(opts.pages) ? opts.pages : []
  const pageSpec = pages.length ? pagesToSpec(pages) : ''
  return [
    ...(pageSpec ? ['--pages', pageSpec] : []),
    ...(opts.figurePages === true ? ['--figure-pages'] : []),
    '--pdf', pdfAbs,
    '--out-dir', outDirAbs,
    '--dpi', String(safe.ocrDpi ?? 150),
    ...(safe.figurePageFallback === true ? ['--fallback-page'] : []),
    ...(safe.figureCaptions === true ? ['--captions'] : []),
    ...(safe.layoutModelPath ? ['--layout-model', safe.layoutModelPath] : []),
  ]
}

/** [359,377,395,396] → "359,377,395-396"，给 figures.py 的 --pages。 */
export function pagesToSpec(pages) {
  const list = Array.isArray(pages)
    ? [...new Set(pages.map(Number).filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
    : []
  const parts = []
  let start = 0
  let last = 0
  const flush = () => {
    if (!start) return
    parts.push(start === last ? String(start) : String(start) + '-' + String(last))
    start = 0
    last = 0
  }
  for (const page of list) {
    if (!start) {
      start = page
      last = page
      continue
    }
    if (page === last + 1) {
      last = page
      continue
    }
    flush()
    start = page
    last = page
  }
  flush()
  return parts.join(',')
}

/**
 * 图版页候选：页缓存里 OCR 没有正文、且不是已判定空白页的页。
 *
 * 扫描书里的整页等值线图/曲线图/相图往往 OCR 不出一行字，正好是这些页；
 * 只对它们整页裁图，成本是单篇几秒，不会像版面模型那样把整本书扫一遍。
 */
/**
 * 图版页候选：页缓存里"几乎没有正文"、且不是已判定空白页的页。
 *
 * 不能只挑"一个字都没有"的页：扫描书里的整页等值线图常常在页眉/图例处
 * 留下二三十个字（如"第 5 章 雷达噪声与干扰环境 · 343"），只按 0 字筛会漏掉。
 * 阈值放宽到 200 字，再由 figures.py 用"页面里有没有图片"二次确认，避免把
 * 只有标题的章节页也裁成图。
 */
export const FIGURE_PAGE_MAX_CHARS = 200

export function figurePageCandidates(rows) {
  const out = []
  for (const row of Array.isArray(rows) ? rows : []) {
    const page = Number(row?.page)
    if (!Number.isInteger(page) || page <= 0) continue
    if (String(row?.source || '') === 'blank') continue
    if (String(row?.text ?? '').trim().length >= FIGURE_PAGE_MAX_CHARS) continue
    out.push(page)
  }
  return [...new Set(out)].sort((a, b) => a - b)
}

/**
 * 从页缓存的文本里取图版页的图注（「图 5.13 大气无线电噪声世界分布图…」）。
 * 没有图注就返回空串：宁可空着，也不编造。
 */
export function figurePageCaption(rows, page) {
  const target = Number(page)
  const row = (Array.isArray(rows) ? rows : []).find(item => Number(item?.page) === target)
  const text = String(row?.text ?? '')
  const lines = text.split(/\n+/).map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean)
  for (const line of lines) {
    if (/^(图|表)\s*[\d一二三四五六七八九十]+/.test(line)) return line.slice(0, 160)
  }
  const inline = /(图|表)\s*[\d一二三四五六七八九十]+[^。；;]{0,80}/.exec(text)
  return inline ? inline[0].replace(/\s+/g, ' ').trim().slice(0, 160) : ''
}

/** 读 pages/<docId>.jsonl（索引阶段的页缓存）；没有就返回 []。 */
export function readPageCacheRows(vault, docId) {
  if (!vault || !docId) return []
  const file = join(vault, '.dsh', 'runtime', 'library', 'pages', String(docId) + '.jsonl')
  if (!existsSync(file)) return []
  const rows = []
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const text = line.trim()
      if (!text) continue
      try {
        const row = JSON.parse(text)
        if (row && typeof row === 'object') rows.push(row)
      } catch {
        // 单行损坏只丢这一行
      }
    }
  } catch {
    return []
  }
  return rows
}

export async function mirrorItem(input) {
  const { detail, settings, vault, pythonExe, force = false, previous = null, dryRun = false, logger, indexRecords = {}, collectionPaths = new Map() } = input
  // 条目身份与附件身份分开：itemKey 稳定、用来识别"同一条目"，docId 用主附件
  // key（storage 目录名），与 docs.jsonl / 既有向量索引保持同一口径。
  const itemKey = refKey(detail?.ref)
  if (!itemKey) throw new Error('条目 ref 里取不到 key')
  const zoteroDataDir = settings.zoteroDataDir
  const itemType = detail.itemType ?? ''
  // Zotero 分类 → 集合路径。Knowledge 集合（及其子集合）进 01Knowledge；
  // 其余按完整集合路径落到 02Literature 下（如 02Literature/808/Clutter）。
  const collectionList = Array.isArray(detail.collections) ? detail.collections : []
  const itemCollections = []
  for (const entry of collectionList) {
    const key = refKey(entry?.ref)
    const path = key ? collectionPaths.get(key) : null
    if (Array.isArray(path) && path.length > 0) itemCollections.push(path)
    else if (entry?.name) itemCollections.push([String(entry.name)])
  }
  const knowledgeCollection = itemCollections.find(path => String(path[0] ?? '').toLowerCase() === 'knowledge')
  const zone = knowledgeCollection ? 'knowledge' : 'literature'
  const primaryCollection = knowledgeCollection || itemCollections[0] || null
  const collectionLabel = primaryCollection ? primaryCollection.join('/') : ''
  // 01Knowledge 本身就是 Knowledge 区，不再多套一层 Knowledge/ 子目录。
  const collectionPath = zone === 'knowledge' ? '' : collectionLabel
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
    collections: itemCollections.map(path => path.join('/')),
    primaryCollection: collectionLabel,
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
  const docId = mainKey || itemKey
  const indexRecord = indexRecords && typeof indexRecords === 'object' ? indexRecords[docId] ?? null : null
  if (!mainFile) {
    return { docId: itemKey, itemKey, mainKey: '', skipped: true, reason: '没有可用的 PDF 附件', ...fields }
  }

  const attachments = storageFiles(zoteroDataDir, mainKey).map(fileName => ({ fileName }))
  const plan = planItemLayout({ attachments })
  const noteStem = plan.mainStem || stemName(mainFile)
  const noteRel = notePath({ zone, noteStem, collectionPath })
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

  // 先写笔记（元数据 + 索引状态），再抽图片/补充材料：每条笔记在同步过程中尽快
  // 出现，不会被 figures.py 的耗时拖住。图片与补充材料抽完后同一函数会再写一次。
  let noteWritten = false
  let figures = Array.isArray(previous?.figures) ? previous.figures : []
  // 分类迁移导致 zone 变化（例如硕士论文从 01Knowledge 移到 02Literature）时，
  // 旧图片还在原 zone 的 figures/ 下，链接会失效：重抽一次图片。
  const previousZone = previous?.notePath ? String(previous.notePath).split('/')[0] : ''
  const zoneChanged = Boolean(previousZone) && previousZone !== ZONES[zone]
  if (zoneChanged) figures = []
  let supplementary = Array.isArray(previous?.supplementary) ? previous.supplementary : []
  const renderStatus = () => renderIndexStatus(indexRecord, { model: settings.embedModel })
  const writeNote = nextFields => {
    const noteAbs = join(vault, noteRel)
    const existingNote = readIfExists(noteAbs)
    const body = existingNote === null
      ? renderNote(nextFields, noteStem)
      : mergeManaged(existingNote, managedSection(nextFields)).content
    const withStatus = mergeStatusBlock(body, renderStatus()).content
    if (dryRun) return
    if (existingNote !== null && existingNote === withStatus) return
    writeAtomic(noteAbs, withStatus)
    noteWritten = true
  }
  fields.figures = figures
  fields.supplementary = supplementary
  writeNote(fields)

  // 图片：已抽过就复用，除非强制重抽。
  if (!figures.length || force) {
    if (dryRun) {
      figures = []
    } else {
      const outDirAbs = join(vault, figuresDirRel)
      ensureDir(outDirAbs)
      const pdfAbs = join(zoteroDataDir, 'storage', mainKey, mainFile)
      const toFigure = figure => ({
        rel: figurePath({ zone, noteStem, file: figure.file }),
        page: Number(figure.page) || 0,
        index: Number(figure.index) || 0,
        kind: figure.kind ?? 'figure',
        caption: figure.caption ?? '',
        source: figure.source ?? '',
      })
      const result = await runJson(pythonExe, scriptPath('figures.py'), figureCommand(
        settings,
        pdfAbs,
        outDirAbs,
      ), { timeoutMs: 30 * 60 * 1000 })
      figures = (result.figures ?? []).map(toFigure)
      // 图版页：OCR 几乎没有正文的页（整页等值线图/曲线图/相图），整页裁成一张图。
      // 只处理这些页，成本单篇几秒；扫全本跑版面模型要几十分钟，默认不做。
      try {
        const pageRows = readPageCacheRows(vault, docId)
        const candidates = figurePageCandidates(pageRows)
        const captionOf = page => figurePageCaption(pageRows, page)
        if (candidates.length) {
          const pageResult = await runJson(pythonExe, scriptPath('figures.py'), figureCommand(
            settings,
            pdfAbs,
            outDirAbs,
            { pages: candidates, figurePages: true },
          ), { timeoutMs: 30 * 60 * 1000 })
          const seen = new Set(figures.map(item => item.rel))
          for (const figure of pageResult.figures ?? []) {
            const row = toFigure(figure)
            // 图版页的图注在页缓存里（OCR/MinerU 抽出的那行「图 5.13 …」），
            // 拿它当 caption，笔记里就能直接看出这张图是什么。
            row.caption = captionOf(row.page)
            if (!seen.has(row.rel)) {
              seen.add(row.rel)
              figures.push(row)
            }
          }
        }
      } catch (error) {
        // 图版页抽图失败只记日志：不能把整篇镜像搞失败。
        logger?.warn?.('[library] 图版页抽图失败 ' + docId + '：' + String(error?.message || error))
      }
    }
  }

  // 补充材料：文本类原样复制；PDF 抽文本层渲染成 Markdown；视频完全跳过。再没有别的类型。
  const collectedSupplementary = []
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
      collectedSupplementary.push({ rel, kind: 'copy', source: entry.fileName })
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
      collectedSupplementary.push({ rel, kind: 'parse', source: entry.fileName })
    }
  }
  supplementary = collectedSupplementary

  fields.figures = figures
  fields.supplementary = supplementary
  writeNote(fields)

  return {
    docId,
    itemKey,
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
 * 在 `state.docs` 里找同一条目的上一次镜像记录。
 *
 * 键是主附件 key；条目换过附件时键会变，所以先用 mainKey 精确命中，
 * 再按 itemKey 线性兜底（记录里会存 itemKey）。找不到返回 null。
 */
export function previousRecordFor(docs, itemKey, mainKey = '') {
  const map = docs && typeof docs === 'object' && !Array.isArray(docs) ? docs : {}
  if (mainKey && map[mainKey]) return map[mainKey]
  if (itemKey && map[itemKey]) return map[itemKey]
  for (const record of Object.values(map)) {
    if (record && typeof record === 'object' && itemKey && record.itemKey === itemKey) return record
  }
  return null
}

/**
 * 全库镜像：逐条比对、写入、回收已消失的条目。
 * @returns {Promise<object>} 统计
 */
export async function syncLibrary(input) {
  const { reader, settings, vault, state, libraryDir, pythonExe, onProgress, shouldStop, logger, dryRun = false, force = false, writeState, replaceDocs, mergeDocs, indexRecords = {}, mirrorItemImpl = mirrorItem } = input
  const started = Date.now()
  const summary = { total: 0, mirrored: 0, unchanged: 0, skipped: 0, skippedNoPdf: 0, trashed: 0, failed: 0, errors: [], docs: {}, bib: null, seconds: 0 }
  const live = new Set()
  // BibTeX 导出用：条目 ref + 指纹要素（citekey/标题/年份/来源/类型）。
  const bibRefs = []
  const bibRows = []
  let offset = 0
  const PAGE = 100
  // 集合树整轮缓存一次：条目详情里的 collections 只有名字，需要路径才能落目录。
  let collectionPaths = new Map()
  try {
    if (reader && typeof reader.listCollections === 'function') collectionPaths = await reader.listCollections()
  } catch (error) {
    if (logger) logger.warn?.('[library] 读取 Zotero 集合树失败（本轮按无分类镜像）：' + String(error?.message || error))
  }

  for (;;) {
    if (typeof shouldStop === 'function' && shouldStop()) {
      summary.stopped = true
      break
    }
    const page = await reader.listItems({ offset, limit: PAGE })
    summary.total = Math.max(summary.total, page.total || 0)
    if (!page.items.length) break
    for (const row of page.items) {
      if (typeof shouldStop === 'function' && shouldStop()) {
        // 页内被停止也要打标：否则 len 不完整却可能走到整表替换，把没扫到的
        // 条目从 state.docs 里抹掉。
        summary.stopped = true
        break
      }
      const itemKey = refKey(row.ref)
      if (!itemKey) continue
      live.add(itemKey)
      if (typeof row.ref === 'string' && row.ref) {
        bibRefs.push(row.ref)
        bibRows.push({
          ref: row.ref,
          citekey: parseCitekey(row.extra),
          title: row.title,
          year: row.year,
          venue: row.venue,
          itemType: row.itemType,
        })
      }
      try {
        const previous = previousRecordFor(state.docs, itemKey)
        const detail = await reader.itemDetail(row.ref)
        const record = await mirrorItemImpl({ detail, settings, vault, pythonExe, force, previous, dryRun, logger, indexRecords, collectionPaths })
        const recordKey = record.docId || itemKey
        live.add(recordKey)
        if (record.skipped) {
          summary.skipped += 1
          summary.skippedNoPdf += 1
        } else if (record.noteWritten || record.moved || !previous) {
          summary.mirrored += 1
        } else {
          summary.unchanged += 1
        }
        summary.docs[recordKey] = {
          ...(previous ?? {}),
          itemKey,
          citekey: record.citekey ?? previous?.citekey ?? '',
          title: record.title ?? previous?.title ?? '',
          author: (record.authors ?? []).join('; ') || previous?.author || '',
          year: record.year ?? previous?.year ?? '',
          hasPdf: record.skipped !== true,
          mainPdf: record.pdfPath ?? previous?.mainPdf ?? '',
          pdfStem: record.pdfStem ?? previous?.pdfStem ?? '',
          notePath: record.notePath ?? previous?.notePath ?? '',
          collections: record.collections ?? previous?.collections ?? [],
          primaryCollection: record.primaryCollection ?? previous?.primaryCollection ?? '',
          figures: record.figures ?? previous?.figures ?? [],
          supplementary: record.supplementary ?? previous?.supplementary ?? [],
          updatedAt: new Date().toISOString(),
          reason: record.reason ?? '',
        }
        // 每篇镜像完立刻把这一条并进 state.docs：中途点「停止」或进程退出时，
        // 已完成的篇目不会白做（旧实现只在整轮成功结束时整表写回，一停就归零，
        // 下次又从头抽图）。整表替换仍在扫描完整结束后做，负责清理换主附件的旧键。
        if (!dryRun && typeof mergeDocs === 'function') {
          try {
            mergeDocs({ [recordKey]: summary.docs[recordKey] })
          } catch (error) {
            if (logger) logger.warn?.('[library] 镜像进度落盘失败 ' + recordKey + '：' + String(error?.message || error))
          }
        }
        if (typeof onProgress === 'function') onProgress({ docId: recordKey, phase: record.skipped ? 'skip' : 'mirror', notePath: record.notePath ?? '' })
      } catch (error) {
        summary.failed += 1
        summary.errors.push({ docId: itemKey, error: String(error?.message || error) })
        if (logger) logger.warn?.('[library] 镜像失败 ' + itemKey + '：' + String(error?.message || error))
      }
    }
    if (summary.stopped === true) break
    if (page.nextOffset === null || page.nextOffset === undefined) break
    offset = page.nextOffset
  }

  // 回收：状态里有、这次全库扫描没再出现的条目。
  for (const [docId, record] of Object.entries(state.docs ?? {})) {
    if (live.has(docId)) continue
    if (record?.itemKey && live.has(record.itemKey)) continue
    if (typeof shouldStop === 'function' && shouldStop()) break
    for (const rel of recordFiles(record)) {
      if (dryRun) continue
      if (moveToTrash(vault, rel)) summary.trashed += 1
    }
  }

  // 整表写回：扫描过的条目都在 summary.docs 里，没扫描到的不在其中。
  // 用整表替换而不是增量合并，才能顺带清掉"换了主附件"留下的旧键。
  // 被停止的那次扫描不完整，绝不能整表覆盖，否则会把还没扫到的条目全删掉。
  if (!dryRun && summary.stopped !== true && typeof replaceDocs === 'function') {
    replaceDocs(summary.docs)
  } else if (!dryRun && summary.stopped !== true && typeof writeState === 'function') {
    writeState(libraryDir, { ...state, docs: summary.docs })
  }

  // BibTeX 导出放在最后：镜像/回收/状态写回都已完成，bib 失败不影响镜像结果。
  const syncBib = settings?.syncBib !== false
  const bibCount = bibRefs.length
  if (!syncBib) {
    summary.bib = { ok: true, disabled: true, path: '03Reference/' + BIB_FILENAME, refs: bibCount }
  } else if (dryRun) {
    summary.bib = { ok: true, dryRun: true, path: '03Reference/' + BIB_FILENAME, refs: bibCount, skipped: 'dry-run' }
  } else if (summary.stopped === true) {
    summary.bib = { ok: true, path: '03Reference/' + BIB_FILENAME, refs: bibCount, skipped: 'stopped' }
  } else {
    summary.bib = await syncBibtex({
      reader,
      vault,
      refs: bibRefs,
      fingerprint: bibRefsFingerprint(bibRows),
      previous: state.bib,
      force,
      docs: summary.docs,
      logger,
    })
  }

  summary.seconds = Math.round((Date.now() - started) / 1000)
  summary.ok = summary.failed === 0
  return summary
}
