import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { archiveModelSession } from './model-stage.js'

export function pathsFor(config) {
  const vault = config.vaultPath
  const runtime = join(vault, '.dsh', 'runtime')
  return Object.freeze({
    VAULT: vault,
    PROJECTS: join(vault, '00Projects'),
    KNOWLEDGE: join(vault, '01Knowledge'),
    LITERATURE: join(vault, '02Literature'),
    REFERENCE: join(vault, '03Reference'),
    SKILL: join(vault, '.dsh', 'skills', 'obsidian-knowledge-evolution'),
    RUNTIME: runtime,
    HISTORY: join(runtime, 'history'),
    CONFLICTS: join(runtime, 'conflicts'),
    HEALTH: join(runtime, 'health-check'),
    LIBRARY: join(runtime, 'library'),
    LIBRARY_DRAFTS: join(runtime, 'library', 'drafts'),
    LIBRARY_CACHE: join(runtime, 'library', 'page-cache'),
    LIBRARY_LOGS: join(runtime, 'library', 'logs'),
  })
}

export function ensureRuntimeDirectories(paths) {
  for (const p of [paths.HISTORY, paths.CONFLICTS, paths.HEALTH]) mkdirSync(p, { recursive: true })
}

/** Runtime directories owned by the library subsystem (created on demand). */
export function ensureLibraryDirectories(paths) {
  for (const p of [paths.LIBRARY, paths.LIBRARY_DRAFTS, paths.LIBRARY_CACHE, paths.LIBRARY_LOGS]) mkdirSync(p, { recursive: true })
}

export function sleep(ms) { return new Promise(resolvePromise => setTimeout(resolvePromise, ms)) }
export function readText(path) { return readFileSync(path, 'utf8').replace(/^\uFEFF/, '') }
export function hashText(text) { return createHash('sha256').update(text, 'utf8').digest('hex') }
export function hashFile(path) { return createHash('sha256').update(readFileSync(path)).digest('hex') }
export function rel(vault, path) { return relative(vault, path).replace(/\\/g, '/') }
export function nowIso() { return new Date().toISOString() }
export function sanitize(value) {
  return String(value).replace(/[<>:"/\\|?*]/g, '_').replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '').slice(0, 90) || '未命名'
}
export function makeUserMessage(text, plugin) {
  return Object.freeze({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: `plugin:${plugin}` } })
}
export function makeStringTool({ name, description, execute }) {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties: { payload_json: { type: 'string', description: '必填。严格 JSON 字符串（不是对象）；完整字段结构、类型、枚举、范围和长度约束见本工具 description，必须一次性按契约提交。' } },
      required: ['payload_json'],
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args) { return execute(args) },
  }
}

export function resolveLogContext(config, paths, logPath) {
  const absoluteLog = resolve(logPath)
  const r = relative(paths.PROJECTS, absoluteLog)
  if (!r || r.startsWith('..') || isAbsolute(r)) return null
  const parts = r.split(/[\\/]+/).filter(Boolean)
  if (parts.length !== 3) return null
  const [projectName, middle, fileName] = parts
  if (middle !== '日志' || !fileName.toLowerCase().endsWith('.md')) return null
  const projectDir = join(paths.PROJECTS, projectName)
  const overview = join(projectDir, '项目概况.md')
  return {
    projectName,
    projectDir,
    projectOverviewPath: overview,
    logPath: absoluteLog,
    projectOverviewRelative: rel(config.vaultPath, overview),
    logRelative: rel(config.vaultPath, absoluteLog),
  }
}

async function waitStable(config, path) {
  let previous = null
  let stable = 0
  for (let i = 0; i < config.stableReadAttempts; i++) {
    if (!existsSync(path)) { await sleep(config.stableReadIntervalMs); continue }
    try {
      const current = hashFile(path)
      if (current === previous) {
        stable += 1
        if (stable >= 1) return true
      } else {
        previous = current
        stable = 0
      }
    } catch {}
    await sleep(config.stableReadIntervalMs)
  }
  return false
}

export async function readStableSourceSnapshot(config, context) {
  if (!(await waitStable(config, context.logPath))) throw new Error(`日志不存在或无法稳定读取: ${context.logPath}`)
  const logText = readText(context.logPath)
  const overviewStable=await waitStable(config, context.projectOverviewPath)
  const projectOverviewAbsent=!overviewStable&&!existsSync(context.projectOverviewPath)
  if(!overviewStable&&!projectOverviewAbsent)throw new Error(`项目概况.md 无法稳定读取: ${context.projectOverviewPath}`)
  if(projectOverviewAbsent&&logText.trim())throw new Error(`缺少项目概况.md: ${context.projectOverviewPath}`)
  const projectOverviewText = projectOverviewAbsent?'':readText(context.projectOverviewPath)
  return {
    context, projectOverviewText, logText, projectOverviewAbsent,
    projectOverviewHash: projectOverviewAbsent?null:hashText(projectOverviewText),
    logHash: hashText(logText),
  }
}

// A removed log is a real source revision. Require the absence to remain
// stable across the normal read window, so an editor's atomic replace is not
// mistaken for a deletion.
export async function readStableMissingSourceSnapshot(config, context) {
  for (let i = 0; i < config.stableReadAttempts; i++) {
    if (existsSync(context.logPath)) throw new Error('日志删除确认期间文件已恢复')
    await sleep(config.stableReadIntervalMs)
  }
  const overviewAbsent = !existsSync(context.projectOverviewPath)
  const projectOverviewText = overviewAbsent ? '' : readText(context.projectOverviewPath)
  if (existsSync(context.logPath)) throw new Error('日志删除确认期间文件已恢复')
  return {
    context, projectOverviewText, logText: '', sourceLogAbsent: true,
    projectOverviewAbsent: overviewAbsent,
    projectOverviewHash: overviewAbsent ? null : hashText(projectOverviewText),
    logHash: 'SOURCE_LOG_ABSENT',
  }
}

export function verifySourceSnapshot(snapshot) {
  if (snapshot.sourceLogAbsent) {
    if (existsSync(snapshot.context.logPath)) return { ok: false, reason: 'source_log_restored' }
  } else {
    if (!existsSync(snapshot.context.logPath)) return { ok: false, reason: 'source_log_missing' }
    if (hashText(readText(snapshot.context.logPath)) !== snapshot.logHash) return { ok: false, reason: 'source_log_changed' }
  }
  if (snapshot.projectOverviewAbsent) {
    if (existsSync(snapshot.context.projectOverviewPath)) return { ok: false, reason: 'project_overview_restored' }
  } else {
    if (!existsSync(snapshot.context.projectOverviewPath)) return { ok: false, reason: 'project_overview_missing' }
    if (hashText(readText(snapshot.context.projectOverviewPath)) !== snapshot.projectOverviewHash) return { ok: false, reason: 'project_overview_changed' }
  }
  if (Array.isArray(snapshot.extraSourceHashes)) {
    for (const item of snapshot.extraSourceHashes) {
      if (!item?.path || !item?.hash) continue
      if (!existsSync(item.path)) return { ok: false, reason: `extra_source_missing:${item.relative || item.path}` }
      if (hashText(readText(item.path)) !== item.hash) return { ok: false, reason: `extra_source_changed:${item.relative || item.path}` }
    }
  }
  return { ok: true }
}

export function walkMarkdownFiles(root) {
  if (!existsSync(root)) return []
  const out = []
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) out.push(full)
    }
  }
  return out.sort((a, b) => a.localeCompare(b, 'zh-CN'))
}

export function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.tmp-${randomUUID()}`
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  renameSync(temp, path)
}

export function writeTextAtomic(path, value, exclusive=false) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.tmp-${randomUUID()}`
  writeFileSync(temp, value, 'utf8')
  try{
    if(exclusive){linkSync(temp,path);unlinkSync(temp)}else renameSync(temp,path)
  }catch(error){if(existsSync(temp))unlinkSync(temp);throw error}
}

export function removeIfExists(path) {
  if (existsSync(path)) unlinkSync(path)
}

export function validKnowledgePath(path) {
  return typeof path === 'string' && /^01Knowledge\/[^/\\<>:"|?*\x00-\x1f]+\.md$/u.test(path)
    && !path.endsWith('/知识模板.md') && !/^01Knowledge\/(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(path)
}

export function pathWithin(root, path) {
  const r = relative(resolve(root), resolve(path))
  if (r === '..' || r.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(r)) return false
  // Resolve existing ancestors too, so junctions/symlinks cannot escape the root.
  let ancestor = resolve(path)
  while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor)
  if (!existsSync(root)) return false
  const physical = relative(realpathSync(root), realpathSync(ancestor))
  return physical !== '..' && !physical.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(physical)
}

export function resolveKnowledgeTarget(config, paths, targetRelative) {
  if (!validKnowledgePath(targetRelative)) {
    throw new Error(`非法知识目标路径: ${targetRelative}`)
  }
  const absolute = resolve(config.vaultPath, ...targetRelative.split('/'))
  const r = relative(paths.KNOWLEDGE, absolute)
  if (!r || r.startsWith('..') || isAbsolute(r) || r.includes('/') || r.includes('\\') || !pathWithin(paths.KNOWLEDGE, absolute)) {
    throw new Error(`知识目标越界: ${targetRelative}`)
  }
  return absolute
}

export function validateKnowledgeDocument(text, sourceLogRelative = null) {
  if (typeof text !== 'string') return { ok: false, reason: '知识正文必须是字符串' }
  if (!/^---\s*\r?\n[\s\S]*?\r?\n---/u.test(text)) return { ok: false, reason: '缺少合法 Frontmatter' }
  const fm = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/u)?.[1] ?? ''
  if (!/(^|\r?\n)type:\s*knowledge\s*(\r?\n|$)/u.test(fm)) return { ok: false, reason: 'Frontmatter 必须包含 type: knowledge' }
  if (!/^#\s+\S+/mu.test(text)) return { ok: false, reason: '缺少一级标题' }
  const requiredLogs = Array.isArray(sourceLogRelative) ? sourceLogRelative : (sourceLogRelative ? [sourceLogRelative] : [])
  for (const log of requiredLogs) {
    if (!hasSourceLink(text, log)) return { ok: false, reason: `知识正文必须保留可点击的来源日志链接，普通路径不算链接: ${log}` }
  }
  return { ok: true }
}

export function hasSourceReference(text, sourceLog) {
  const normalize = value => value.trim().replace(/\\/g, '/').replace(/\.md$/i, '')
  const expected = normalize(sourceLog)
  for (const match of text.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/gu)) {
    if (normalize(match[1]) === expected) return true
  }
  return text.includes(sourceLog)
}

// Legacy bare paths remain discoverable by hasSourceReference, but newly
// written knowledge must contain actual links that Obsidian can index.
export function hasSourceLink(text, sourceLog) {
  const normalize=value=>{
    let decoded=value.trim()
    try{decoded=decodeURIComponent(decoded)}catch{}
    return decoded.replace(/\\/g,'/').split('#')[0].replace(/\.md$/i,'')
  }
  const expected=normalize(sourceLog)
  const rendered=String(text).replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/gu,'').replace(/`[^`\r\n]*`/gu,'')
  for(const match of rendered.matchAll(/(?<!\\)\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/gu)){
    if(normalize(match[1])===expected)return true
  }
  for(const match of rendered.matchAll(/(?<!\\)\[[^\]\r\n]*\]\(\s*(?:<([^>\n]+)>|([^\n]*?))(?:\s+"[^"\n]*")?\s*\)/gu)){
    if(normalize(match[1]||match[2])===expected)return true
  }
  return false
}


export function candidateEvidence(candidate, snapshot = null) {
  const raw = Array.isArray(candidate?.evidence) ? candidate.evidence : []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    const source_log = typeof item?.source_log === 'string' ? item.source_log.trim() : ''
    const excerpt = typeof item?.excerpt === 'string' ? item.excerpt.trim() : ''
    if (!source_log || !excerpt) continue
    const key = `${source_log}\n${excerpt}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ source_log, excerpt })
  }
  if (!out.length && snapshot?.context?.logRelative && candidate?.evidence_excerpt) {
    out.push({ source_log: snapshot.context.logRelative, excerpt: String(candidate.evidence_excerpt).trim() })
  }
  return out
}

export function candidateSourceLogs(candidate, snapshot = null) {
  return [...new Set(candidateEvidence(candidate, snapshot).map(item => item.source_log))]
}


export async function archiveInternalSession(ctx, sessionId) {
  await archiveModelSession(ctx,sessionId)
}
