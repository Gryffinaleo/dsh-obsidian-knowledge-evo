/**
 * Obsidian 知识库「完整性检测」：用户在插件设置里手动指定库根目录时，
 * 先证明这确实是本插件能用的库，再允许保存。
 *
 * 类比 Zotero 在用户指定数据目录时的校验：不是只看文件夹存在，而是查标志文件、
 * 目录骨架、镜像/索引产物与写权限，最后给出逐项 `ok / warn / error` 报告。
 * 结构参考开源做法（`.obsidian/` 作为库标志、骨架目录 audit、runtime/index 一致性），
 * 但检查项按本插件的实际产物（02Literature 镜像、04Embedded-vector 向量索引、
 * .dsh/runtime/library 运行期状态）定制。
 *
 * 纯同步实现、有界扫描，绝不因为库很大而卡住设置页；任何异常都收进报告，不抛。
 *
 * @module dsh-obsidian-knowledge-evo/library/vault-check
 */
import { existsSync, readdirSync, readFileSync, statfsSync, statSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { listIndexes } from './index-store.js'

/** 本知识库的固定骨架目录；缺一个只是 warn，缺三个以上说明很可能选错文件夹。 */
export const VAULT_SKELETON = Object.freeze(['00Projects', '01Knowledge', '02Literature', '03Reference', '04Embedded-vector'])

/** Obsidian 库标志目录。 */
export const OBSIDIAN_DIR = '.obsidian'

/** `.obsidian/` 里任一文件即可证明这是 Obsidian 库（新建的空库可能暂时只有这些）。 */
const OBSIDIAN_MARKERS = Object.freeze(['app.json', 'workspace.json', 'appearance.json', 'core-plugins.json', 'community-plugins.json', 'graph.json'])

/** 扫描 Markdown 时跳过的大目录/垃圾目录。 */
const SKIP_DIRS = Object.freeze(new Set(['.obsidian', '.git', 'node_modules', '.trash', '.dsh', '04Embedded-vector', '__pycache__', '.venv', 'venv']))

/** 单次扫描的目录条目上限，防止超大库把设置页拖死。 */
const MAX_SCAN_ENTRIES = 200000

/** 一个检查项。level=error 阻断保存；warn 允许保存但提示；ok 正常。 */
function check(id, level, label, detail) {
  return { id, level, label, detail: String(detail ?? '') }
}

/** 目录存在且可列出。 */
function listable(dir) {
  try {
    readdirSync(dir, { withFileTypes: true })
    return true
  } catch {
    return false
  }
}

/** 递归数 `.md` 文件（有界、跳过垃圾目录）。返回 `{count, truncated}`。 */
function countMarkdown(root, budget = MAX_SCAN_ENTRIES) {
  const stack = [root]
  let count = 0
  let visited = 0
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        stack.push(join(dir, entry.name))
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        count += 1
      }
      visited += 1
      if (visited >= budget) return { count, truncated: true }
    }
  }
  return { count, truncated: false }
}

/** 数 bib 里的 `@type{` 条目（不含注释行）。 */
function countBibEntries(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return 0
  }
  let count = 0
  for (const line of text.split('\n')) {
    if (/^\s*@[A-Za-z]+\s*[{(]/.test(line)) count += 1
  }
  return count
}

/** 读一个 JSON 对象；失败返回 null。 */
function readJson(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 字节数的可读写法（只用于报告）。 */
function fmtBytes(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return value + ' B'
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
  if (value < 1024 * 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + ' MB'
  return (value / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
}

/**
 * 检测一个候选库目录，返回逐项报告。
 *
 * @param {string} candidate 用户填写的库根目录（绝对路径优先；相对路径会按当前进程 cwd 解析并给出 warn）
 * @param {{zoteroDataDir?:string, embedModel?:string, probeWrite?:boolean}} [options]
 * @returns {{path:string, ok:boolean, checks:Array<{id:string,level:'ok'|'warn'|'error',label:string,detail:string}>, summary:{ok:number,warn:number,error:number}, stats:object, index:object|null}}
 */
export function inspectVault(candidate, options = {}) {
  const checks = []
  const raw = String(candidate ?? '').trim()
  const stats = {
    literatureNotes: 0,
    knowledgeNotes: 0,
    projectNotes: 0,
    bibEntries: 0,
    runtimeState: false,
    indexedDocs: 0,
  }
  let index = null

  if (raw === '') {
    checks.push(check('path', 'error', '库目录', '路径为空：请填写 Obsidian 库的根目录。'))
    return finish('', checks, stats, index)
  }

  const absolute = isAbsolute(raw)
  const target = resolve(raw)
  if (!absolute) {
    checks.push(check('path', 'warn', '库目录', '填的是相对路径，已按当前进程工作目录解析为 ' + target + '；' +
      '为了让其它工作区/其它会话也能找到同一个库，建议改成绝对路径。'))
  }
  if (!existsSync(target)) {
    checks.push(check('exists', 'error', '目录存在', '目录不存在：' + target))
    return finish(target, checks, stats, index)
  }
  let stat
  try {
    stat = statSync(target)
  } catch (error) {
    checks.push(check('exists', 'error', '目录存在', '无法读取：' + String(error?.message || error)))
    return finish(target, checks, stats, index)
  }
  if (!stat.isDirectory()) {
    checks.push(check('exists', 'error', '目录存在', '选中的是文件，不是目录：' + target))
    return finish(target, checks, stats, index)
  }
  checks.push(check('exists', 'ok', '目录存在', target))

  // 1) Obsidian 库标志：没有 .obsidian/ 就不是 Obsidian 库。
  const obsidianDir = join(target, OBSIDIAN_DIR)
  if (!existsSync(obsidianDir)) {
    checks.push(check('obsidian', 'error', 'Obsidian 库标志', '缺少 ' + OBSIDIAN_DIR + '/ 目录：这不是一个 Obsidian 库（或选了库的子文件夹）。'))
  } else if (!listable(obsidianDir)) {
    checks.push(check('obsidian', 'error', 'Obsidian 库标志', OBSIDIAN_DIR + '/ 存在但无法读取，检查权限。'))
  } else {
    const markers = OBSIDIAN_MARKERS.filter(name => existsSync(join(obsidianDir, name)))
    checks.push(check('obsidian', 'ok', 'Obsidian 库标志', OBSIDIAN_DIR + '/ 存在' +
      (markers.length > 0 ? '（' + markers.join('、') + '）' : '（暂无可识别的配置文件，可能是刚建的空库）')))
  }

  // 2) 目录骨架：本知识库的固定结构。
  const missing = []
  for (const name of VAULT_SKELETON) {
    if (!existsSync(join(target, name))) missing.push(name)
  }
  if (missing.length === 0) {
    checks.push(check('skeleton', 'ok', '目录骨架', VAULT_SKELETON.join('、') + ' 都在'))
  } else if (missing.length >= 3) {
    checks.push(check('skeleton', 'error', '目录骨架', '缺少 ' + missing.length + '/5 个目录（' + missing.join('、') +
      '）：结构不像本知识库，确认选的是库根目录。'))
  } else {
    checks.push(check('skeleton', 'warn', '目录骨架', '缺少 ' + missing.join('、') + '（首次使用可忽略，插件不会自动创建这些目录）'))
  }

  // 3) 文献镜像与笔记规模：只统计、不阻断。
  const literature = existsSync(join(target, '02Literature')) ? countMarkdown(join(target, '02Literature')) : { count: 0, truncated: false }
  stats.literatureNotes = literature.count
  if (literature.count === 0) {
    checks.push(check('literature', 'warn', '02Literature 镜像', '还没有 Markdown 笔记：要么还没镜像，要么选错了库。'))
  } else {
    checks.push(check('literature', 'ok', '02Literature 镜像',
      literature.count + ' 篇笔记' + (literature.truncated ? '（扫描达到上限，只统计了前 ' + MAX_SCAN_ENTRIES + ' 个条目）' : '')))
  }
  if (existsSync(join(target, '01Knowledge'))) stats.knowledgeNotes = countMarkdown(join(target, '01Knowledge')).count
  if (existsSync(join(target, '00Projects'))) stats.projectNotes = countMarkdown(join(target, '00Projects')).count

  // 4) 引用库：citation 的兜底来源。约定是 03Reference/*.bib（文件名不固定）。
  const referenceDir = join(target, '03Reference')
  let bibFiles = []
  try {
    bibFiles = readdirSync(referenceDir).filter(name => /\.bib$/i.test(name)).sort()
  } catch {
    bibFiles = []
  }
  if (bibFiles.length === 0) {
    checks.push(check('bib', 'warn', '引用库', '缺少 03Reference/*.bib：引用/citekey 会缺失（可从 Zotero 导出补上）。'))
  } else {
    stats.bibEntries = bibFiles.reduce((sum, name) => sum + countBibEntries(join(referenceDir, name)), 0)
    checks.push(stats.bibEntries > 0
      ? check('bib', 'ok', '引用库', bibFiles.join('、') + ' 共 ' + stats.bibEntries + ' 条记录')
      : check('bib', 'warn', '引用库', bibFiles.join('、') + ' 存在但没有可解析的 @ 条目。'))
  }

  // 5) 运行期目录与状态：插件在这个库上跑过没有。
  const libraryDir = join(target, '.dsh', 'runtime', 'library')
  if (!existsSync(libraryDir)) {
    checks.push(check('runtime', 'warn', '插件运行期目录', '.dsh/runtime/library 还不存在：插件第一次运行时会自动创建。'))
  } else {
    checks.push(check('runtime', 'ok', '插件运行期目录', libraryDir))
    const state = readJson(join(libraryDir, 'library-state.json'))
    const docs = state && state.docs && typeof state.docs === 'object' ? Object.keys(state.docs).length : 0
    stats.runtimeState = state !== null
    stats.indexedDocs = readDocsCount(join(target, '04Embedded-vector'))
    if (state === null) {
      checks.push(check('state', 'warn', '镜像状态', '没有可读的 library-state.json：可能还没同步过，或状态文件损坏。'))
    } else {
      checks.push(check('state', 'ok', '镜像状态', '已镜像 ' + docs + ' 篇'))
    }
  }

  // 6) 向量索引：存在、可读、元数据与向量文件一致。
  const vectorRoot = join(target, '04Embedded-vector')
  if (!existsSync(vectorRoot)) {
    checks.push(check('index', 'warn', '向量索引', '还没有 04Embedded-vector 目录：需要跑一次建索引。'))
  } else {
    let indexes = []
    try {
      indexes = listIndexes(vectorRoot)
    } catch (error) {
      checks.push(check('index', 'error', '向量索引', '读取索引目录失败：' + String(error?.message || error)))
    }
    if (indexes.length === 0) {
      checks.push(check('index', 'warn', '向量索引', '04Embedded-vector 下没有可识别的索引：需要跑一次建索引。'))
    } else {
      const latest = indexes[0]
      index = { name: latest.name, model: latest.model, dim: latest.dim, count: latest.count, bytes: latest.bytes, hasChunks: latest.hasChunks, indexes: indexes.length }
      const problems = []
      if (!latest.model) problems.push('meta.json 缺少模型名')
      if (!(latest.dim > 0)) problems.push('meta.json 缺少有效维度')
      if (latest.dim > 0 && latest.count > 0) {
        const expected = latest.count * latest.dim * 4
        if (latest.bytes !== expected) {
          problems.push('vectors.f32 大小 ' + fmtBytes(latest.bytes) + ' 与 ' + latest.count + ' 块 × ' + latest.dim + ' 维不一致（可能写入未完成）')
        }
      }
      if (!latest.hasChunks) problems.push('缺少 chunks.jsonl')
      const modelHint = String(options.embedModel || '').trim()
      if (modelHint && latest.model && latest.model !== modelHint) {
        problems.push('索引模型是 ' + latest.model + '，当前设置是 ' + modelHint + '（设置页显示为“需重建索引”）')
      }
      if (problems.length > 0) {
        checks.push(check('index', 'error', '向量索引', problems.join('；')))
      } else {
        checks.push(check('index', 'ok', '向量索引',
          indexes.length + ' 个索引，最新 ' + latest.name + '（' + latest.model + ' / ' + latest.dim + ' 维 / ' +
          latest.count + ' 块 / ' + fmtBytes(latest.bytes) + '）'))
      }
    }
  }

  // 7) 写权限：插件要往 .dsh/runtime/library 与 02Literature 写文件。
  if (options.probeWrite !== false) {
    const probeDir = join(libraryDir)
    const probeFile = join(probeDir, '.vault-check-' + process.pid + '.tmp')
    try {
      mkdirSync(probeDir, { recursive: true })
      writeFileSync(probeFile, 'ok', 'utf8')
      rmSync(probeFile, { force: true })
      checks.push(check('writable', 'ok', '写权限', '可以在库内创建文件'))
    } catch (error) {
      checks.push(check('writable', 'error', '写权限', '库目录不可写：' + String(error?.message || error)))
    }
  }

  // 8) 磁盘空间：建索引/OCR 缓存很吃空间。
  try {
    if (typeof statfsSync === 'function') {
      const fsStat = statfsSync(target)
      const free = Number(fsStat.bavail) * Number(fsStat.bsize)
      if (Number.isFinite(free)) {
        checks.push(free < 2 * 1024 * 1024 * 1024
          ? check('disk', 'warn', '磁盘空间', '剩余 ' + fmtBytes(free) + '，建索引/OCR 缓存可能不够')
          : check('disk', 'ok', '磁盘空间', '剩余 ' + fmtBytes(free)))
      }
    }
  } catch {
    // statfs 不可用（旧 Node/权限）时跳过，不影响结论
  }

  // 9) Zotero 数据目录（可选）：镜像的来源。
  const zoteroDir = String(options.zoteroDataDir ?? '').trim()
  if (zoteroDir) {
    const storage = join(zoteroDir, 'storage')
    const sqlite = join(zoteroDir, 'zotero.sqlite')
    if (!existsSync(zoteroDir)) {
      checks.push(check('zotero', 'warn', 'Zotero 数据目录', '设置的 Zotero 数据目录不存在：' + zoteroDir))
    } else if (!existsSync(sqlite) && !existsSync(storage)) {
      checks.push(check('zotero', 'warn', 'Zotero 数据目录', '目录里既没有 zotero.sqlite 也没有 storage：可能选错了。'))
    } else {
      checks.push(check('zotero', 'ok', 'Zotero 数据目录', zoteroDir))
    }
  }

  return finish(target, checks, stats, index)
}

/** 数 docs.jsonl 的条数（只读行数，不解析；坏行不计）。 */
function readDocsCount(libraryDir) {
  try {
    const text = readFileSync(join(libraryDir, 'docs.jsonl'), 'utf8')
    let count = 0
    for (const line of text.split('\n')) {
      if (line.trim()) count += 1
    }
    return count
  } catch {
    return 0
  }
}

/** 汇总各项检查，得出最终报告。 */
function finish(path, checks, stats, index) {
  const summary = { ok: 0, warn: 0, error: 0 }
  for (const item of checks) summary[item.level] += 1
  return {
    path,
    ok: summary.error === 0,
    checks,
    summary,
    stats,
    index,
  }
}
