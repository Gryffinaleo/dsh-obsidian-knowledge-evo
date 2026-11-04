/**
 * 文献入库的命名与落位规则（纯函数，无 IO，便于单测）。
 *
 * 规则来源（用户确认）：
 *  1. 主 PDF = Zotero 里被 Attanger 按 `{firstCreator} - {year} - {title(≤100)}` 重命名过文件名的那个附件；
 *     判定用**文件名**，不是 Zotero 的 title 字段。
 *  2. 主笔记名 = 主 PDF 文件名去扩展名。
 *  3. 其余 PDF 解析成 Markdown、其余文本类文件只复制，统一落到
 *     `02Literature/Supplementary/Supplementary - NN - {firstCreator} - {year} - {title}`，NN 从 01 起按条目内顺序递增。
 *  4. 视频类一律跳过（不复制、不登记）。
 *  5. 图片落 `figures/<笔记名>/p<页码3位>-fig<序2位>.png`，不使用下划线辅助目录。
 *
 * @module dsh-obsidian-knowledge-evo/library/naming
 */

/** 主笔记所在分区：书籍走 01Knowledge，论文走 02Literature。 */
export const ZONES = Object.freeze({ knowledge: '01Knowledge', literature: '02Literature' })
/** 补充材料（解析结果与只复制的文本类文件）的固定目录。 */
export const SUPPLEMENTARY_DIR = '02Literature/Supplementary'
/** 图片目录名（每分区各一个 figures 根，其下按笔记名分目录）。 */
export const FIGURES_DIR = 'figures'

/** 视频类扩展名：完全跳过。 */
export const VIDEO_EXT = Object.freeze(['.mp4', '.avi', '.mkv', '.mov', '.webm', '.flv', '.wmv', '.m4v', '.mpg', '.mpeg', '.3gp', '.rmvb', '.ts'])
/** 文本类扩展名：只复制，不解析。 */
export const TEXT_DOC_EXT = Object.freeze(['.xlsx', '.xls', '.docx', '.doc', '.pptx', '.ppt', '.html', '.htm', '.txt', '.csv', '.md', '.rtf', '.odt', '.ods', '.odp', '.epub', '.tex', '.bib'])

/** Windows 非法字符与保留名。 */
const ILLEGAL = /[<>:"/\\|?*\u0000-\u001f]/g
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
export const MAX_SEGMENT = 100
export const MAX_PATH = 240

/** 扩展名（小写，含点）；无扩展名返回空串。 */
export function extName(fileName) {
  const base = String(fileName ?? '')
  const at = base.lastIndexOf('.')
  return at <= 0 ? '' : base.slice(at).toLowerCase()
}

/** 去扩展名的文件名。 */
export function stemName(fileName) {
  const base = String(fileName ?? '')
  const at = base.lastIndexOf('.')
  return at <= 0 ? base : base.slice(0, at)
}

/** 附件是否视频（跳过）。 */
export function isVideo(fileName) {
  return VIDEO_EXT.includes(extName(fileName))
}

/** 附件是否文本类（只复制）。 */
export function isTextDoc(fileName) {
  return TEXT_DOC_EXT.includes(extName(fileName))
}

/** 附件是否 PDF。 */
export function isPdf(fileName) {
  return extName(fileName) === '.pdf'
}

/** 单段文件/目录名净化：非法字符、保留名、长度。 */
export function sanitizeSegment(input) {
  let out = String(input ?? '').replace(ILLEGAL, '_').replace(/\s+/g, ' ').trim()
  out = out.replace(/^[.\s]+|[.\s]+$/g, '')
  if (out.length > MAX_SEGMENT) out = out.slice(0, MAX_SEGMENT).trim()
  if (!out) out = '未命名'
  if (RESERVED.test(out)) out = '_' + out
  return out
}

/**
 * 解析 Attanger 模板文件名：`{firstCreator} - {year} - {title(≤100)}.pdf`。
 * 命中返回 `{author, year, title, stem}`；不命中返回 null（调用方回退 bestAttachment 并标注 needs_attanger）。
 */
export function parseAttangerName(fileName) {
  const stem = stemName(fileName)
  const m = /^(.+?) - (\d{4}) - (.+)$/u.exec(stem)
  if (!m) return null
  const [, author, year, title] = m
  if (!author.trim() || !title.trim()) return null
  if (title.length > MAX_SEGMENT + 20) return null
  return { author: author.trim(), year, title: title.trim(), stem }
}

/**
 * 从附件列表里挑主 PDF：
 *  - 优先文件名匹配 Attanger 模板者（多份命中取页数最多，页数未知取第一份）；
 *  - 否则取第一份 PDF，并标注 needsAttanger。
 * @param {Array<{fileName:string, pages?:number}>} attachments
 * @returns {{main:object|null, needsAttanger:boolean, parsed:object|null}}
 */
export function pickMainAttachment(attachments) {
  const list = Array.isArray(attachments) ? attachments.filter((a) => a && isPdf(a.fileName)) : []
  if (list.length === 0) return { main: null, needsAttanger: true, parsed: null }
  const matched = list
    .map((a) => ({ a, parsed: parseAttangerName(a.fileName) }))
    .filter((x) => x.parsed !== null)
  if (matched.length > 0) {
    matched.sort((x, y) => (y.a.pages ?? 0) - (x.a.pages ?? 0))
    return { main: matched[0].a, needsAttanger: false, parsed: matched[0].parsed }
  }
  return { main: list[0], needsAttanger: true, parsed: null }
}

/**
 * 条目的落位计划：主笔记、补充件、被跳过的视频。
 * @param {{attachments:Array<{fileName:string,pages?:number}>}} input
 * @param {{citekey?:string}} [meta]
 */
export function planItemLayout(input) {
  const attachments = (input?.attachments ?? []).filter((a) => a && a.fileName)
  const videos = attachments.filter((a) => isVideo(a.fileName)).map((a) => a.fileName)
  const { main, needsAttanger, parsed } = pickMainAttachment(attachments)
  const author = parsed?.author ?? ''
  const year = parsed?.year ?? ''
  const title = parsed?.title ?? (main ? sanitizeSegment(stemName(main.fileName)) : '')
  const mainStem = main ? sanitizeSegment(stemName(main.fileName)) : ''
  const supplementary = []
  let n = 0
  for (const a of attachments) {
    if (a === main || isVideo(a.fileName)) continue
    n += 1
    const kind = isPdf(a.fileName) ? 'parse' : 'copy'
    supplementary.push({
      fileName: a.fileName,
      num: n,
      kind,
      // 解析产物是 Markdown；只复制的文件保留原扩展名。
      name: supplementaryName({ author, year, title, num: n, ext: kind === 'parse' ? '.md' : extName(a.fileName) }),
    })
  }
  return { main: main ?? null, mainStem, needsAttanger, parsed, supplementary, videos }
}

/** `Supplementary - NN - author - year - title.ext`；缺项自动省略分隔符。 */
export function supplementaryName({ author, year, title, num, ext }) {
  const parts = ['Supplementary', String(num).padStart(2, '0')]
  if (author) parts.push(sanitizeSegment(author))
  if (year) parts.push(sanitizeSegment(String(year)))
  if (title) parts.push(sanitizeSegment(String(title).slice(0, MAX_SEGMENT)))
  return parts.join(' - ') + (ext || '')
}

/** 图片文件名前缀：图 / 表 / 公式。 */
export const FIGURE_KIND_PREFIX = Object.freeze({ figure: 'fig', table: 'tab', formula: 'eq' })

/** 图片文件名：`p012-fig01.png`（表格 `p012-tab01.png`，公式 `p012-eq01.png`）。 */
export function figureName(page, index, kind = 'figure', ext = '.png') {
  const p = String(Math.max(1, Number(page) || 1)).padStart(3, '0')
  const i = String(Math.max(1, Number(index) || 1)).padStart(2, '0')
  const prefix = FIGURE_KIND_PREFIX[kind] ?? FIGURE_KIND_PREFIX.figure
  return 'p' + p + '-' + prefix + i + ext
}

/**
 * 组装库内路径（始终用 `/`，返回相对库根）。
 * @param {{zone:'knowledge'|'literature', collectionPath?:string, noteStem:string}} input
 */
export function notePath(input) {
  const root = ZONES[input.zone] ?? ZONES.literature
  const segs = String(input.collectionPath ?? '')
    .split('/')
    .filter(Boolean)
    .map(sanitizeSegment)
  return [root, ...segs, sanitizeSegment(input.noteStem) + '.md'].join('/')
}

/** 补充材料路径（扁平目录）。 */
export function supplementaryPath(fileName) {
  return SUPPLEMENTARY_DIR + '/' + sanitizeSegment(fileName)
}

/** 图片路径：`<zone>/figures/<笔记名>/<figure>`（不需要下划线前缀）。 */
export function figurePath({ zone, noteStem, file }) {
  const root = ZONES[zone] ?? ZONES.literature
  return [root, FIGURES_DIR, sanitizeSegment(noteStem), file].join('/')
}

/** 路径总长护栏（Windows 260 限制留余量）。 */
export function fitPath(vaultRoot, relPath, max = MAX_PATH) {
  const full = String(vaultRoot ?? '').replace(/\\/g, '/') + '/' + relPath
  if (full.length <= max) return relPath
  const segs = relPath.split('/')
  const file = segs.pop() ?? ''
  const ext = extName(file)
  const keep = Math.max(12, file.length - (full.length - max))
  const trimmed = file.slice(0, Math.max(1, keep - ext.length)) + ext
  return [...segs, trimmed].join('/')
}
