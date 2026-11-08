/**
 * 笔记里的「索引状态」受管块。
 *
 * 与 `sync.ts` 的 `<!-- ls:begin -->…<!-- ls:end -->` 分开：那个块由镜像同步整体
 * 重写（元数据/图片/补充材料），这个块只描述"这篇在向量库里处于什么状态"，
 * 由同步与建索引各自更新。两个块互不覆盖，用户写在块外的正文永远不动。
 *
 * @module dsh-obsidian-knowledge-evo/library/note-status
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const STATUS_BEGIN = '<!-- ls:status:begin -->'
export const STATUS_END = '<!-- ls:status:end -->'

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function count(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/**
 * 把 docs.jsonl 记录压成状态块正文（Markdown）。
 *
 * 输入是 `docs.jsonl` 的条目（可能为 null：还没索引）和可选补充材料统计。
 * 输出刻意保持短：读者一眼看到"这篇能不能被检索"。
 * @param {object|null} record
 * @param {{suppDone?:number, suppTotal?:number, model?:string}} [extra]
 * @returns {string}
 */
export function renderIndexStatus(record, extra = {}) {
  const rows = ['## 索引状态', '']
  const push = (label, value) => {
    if (value === undefined || value === null || value === '') return
    rows.push('- ' + label + '：' + value)
  }
  if (!isPlainObject(record) || !record.fingerprint) {
    push('状态', '未索引（排队中）')
  } else {
    const pages = count(record.pages)
    const textPages = count(record.textPages)
    const ocrPages = count(record.ocrPages)
    const needsOcr = count(record.needsOcr)
    const chunks = count(record.chunks)
    if (needsOcr > 0) {
      push('状态', '待 OCR ' + needsOcr + '/' + pages + ' 页（已 OCR ' + ocrPages + ' 页）')
    } else {
      push('状态', '已索引')
    }
    push('页数', pages + (textPages || ocrPages ? '（文本 ' + textPages + ' · OCR ' + ocrPages + '）' : ''))
    push('向量块', chunks)
    if (record.ocrFailed) push('OCR 失败页', count(record.ocrFailed) + '（下一轮重试）')
    if (record.ocrSkipped) push('OCR 放弃页', count(record.ocrSkipped) + '（连续失败 3 次）')
    push('索引时间', record.indexedAt ?? '')
    push('嵌入模型', record.indexModel ?? extra.model ?? '')
  }
  const suppTotal = count(extra.suppTotal)
  if (suppTotal > 0) push('补充材料', count(extra.suppDone) + '/' + suppTotal + ' 已入库')
  // 尾部放回链：从笔记直接跳回检索入口，省得读者记命令。
  rows.push('')
  rows.push('> 检索：`/obsidian search <关键词>` 或让模型调用 `lit_search`；图片与视频不入向量索引。')
  return rows.join('\n')
}

/**
 * 只替换状态块内部；文件里没有状态块时追加到末尾。块外内容原样保留。
 * @returns {{content:string, changed:boolean}}
 */
export function mergeStatusBlock(existing, section) {
  const text = String(existing ?? '')
  const block = STATUS_BEGIN + '\n' + String(section ?? '').trim() + '\n' + STATUS_END
  const start = text.indexOf(STATUS_BEGIN)
  const end = text.indexOf(STATUS_END)
  if (start >= 0 && end > start) {
    const current = text.slice(start, end + STATUS_END.length)
    return { content: text.slice(0, start) + block + text.slice(end + STATUS_END.length), changed: current !== block }
  }
  const trimmed = text.replace(/\s+$/, '')
  return { content: trimmed ? trimmed + '\n\n' + block + '\n' : block + '\n', changed: true }
}

function writeAtomic(file, content) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, file)
  return file
}

/**
 * 更新一篇笔记的索引状态块。文件不存在（例如还没镜像）时返回 false，不创建文件：
 * 建索引不能反过来决定笔记是否存在，那条关系由同步负责。
 * @param {string} vaultPath
 * @param {string} notePath 相对库根的笔记路径
 * @param {string} section renderIndexStatus 的输出
 * @returns {{updated:boolean, reason?:string}}
 */
export function updateNoteStatus(vaultPath, notePath, section) {
  const rel = String(notePath ?? '').trim()
  if (!vaultPath || !rel) return { updated: false, reason: 'missing-path' }
  const file = join(vaultPath, rel)
  if (!existsSync(file)) return { updated: false, reason: 'no-note' }
  let existing
  try {
    existing = readFileSync(file, 'utf8')
  } catch (error) {
    return { updated: false, reason: String(error?.message || error) }
  }
  const merged = mergeStatusBlock(existing, section)
  if (!merged.changed) return { updated: false, reason: 'unchanged' }
  try {
    writeAtomic(file, merged.content)
  } catch (error) {
    return { updated: false, reason: String(error?.message || error) }
  }
  return { updated: true }
}
