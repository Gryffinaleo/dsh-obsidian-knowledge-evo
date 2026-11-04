/**
 * 自动发现 Zotero 数据目录与 Obsidian 库路径。
 *
 * 两个都属于"用户机器上的既定事实"，不该让用户手填。探测顺序：
 *  - Zotero：`<APPDATA>/Zotero/Zotero/Profiles/<profile>/prefs.js` 里的
 *    `extensions.zotero.dataDir`（仅在 `useDataDir` 为真时生效），
 *    否则回退到 `<HOME>/Zotero`。
 *  - Obsidian：`<APPDATA>/obsidian/obsidian.json` 的 `vaults`，
 *    优先 `open: true` 的那个；只有一个库时直接用它；多个且都未打开则判为歧义。
 *
 * 纯函数式：所有根目录都能注入，便于单测，不依赖真实用户环境。
 * @module dsh-obsidian-knowledge-evo/library/detect
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 读 prefs.js 里所有 `user_pref("key", value);`，值按 JS 字面量粗解析。 */
export function parsePrefs(text) {
  const out = new Map()
  const re = /user_pref\(\s*"([^"]+)"\s*,\s*("(?:[^"\\]|\\.)*"|true|false|-?\d+)\s*\)\s*;/g
  let m
  while ((m = re.exec(String(text ?? '')))) {
    const raw = m[2]
    let value = raw
    if (raw.startsWith('"')) {
      try {
        value = JSON.parse(raw)
      } catch {
        value = raw.slice(1, -1)
      }
    } else if (raw === 'true') value = true
    else if (raw === 'false') value = false
    else value = Number(raw)
    out.set(m[1], value)
  }
  return out
}

function newestProfile(prefsRoot) {
  if (!existsSync(prefsRoot)) return null
  let best = null
  for (const name of readdirSync(prefsRoot)) {
    const file = join(prefsRoot, name, 'prefs.js')
    if (!existsSync(file)) continue
    const mtime = statSync(file).mtimeMs
    if (!best || mtime > best.mtime) best = { profile: name, prefsFile: file, mtime }
  }
  return best
}

/**
 * @param {{appData?:string, home?:string}} [env]
 * @returns {{dataDir:string|null, source:'prefs'|'default'|'none', prefsFile:string|null, profile:string|null}}
 */
export function detectZoteroDataDir(env = {}) {
  const appData = env.appData ?? process.env.APPDATA
  const home = env.home ?? process.env.USERPROFILE ?? process.env.HOME
  const none = { dataDir: null, source: 'none', prefsFile: null, profile: null }
  if (!appData || !home) return none
  const profile = newestProfile(join(appData, 'Zotero', 'Zotero', 'Profiles'))
  if (profile) {
    const prefs = parsePrefs(readFileSync(profile.prefsFile, 'utf8'))
    const custom = prefs.get('extensions.zotero.dataDir')
    const useCustom = prefs.get('extensions.zotero.useDataDir')
    if (useCustom === true && typeof custom === 'string' && custom.trim()) {
      return { dataDir: custom.trim(), source: 'prefs', prefsFile: profile.prefsFile, profile: profile.profile }
    }
    if (useCustom === false || useCustom === undefined) {
      return { dataDir: join(home, 'Zotero'), source: 'default', prefsFile: profile.prefsFile, profile: profile.profile }
    }
  }
  // 没有可用 profile 时仍给默认位置，让调用方决定是否采信。
  const fallback = join(home, 'Zotero')
  if (existsSync(fallback)) return { dataDir: fallback, source: 'default', prefsFile: null, profile: null }
  return none
}

/** 从数据目录推出 sqlite 与 storage 的绝对路径（只做拼接与存在性标注）。 */
export function zoteroPaths(dataDir) {
  if (!dataDir) return { dataDir: null, sqlite: null, wal: null, storage: null, sqliteExists: false, storageExists: false }
  const sqlite = join(dataDir, 'zotero.sqlite')
  const storage = join(dataDir, 'storage')
  return {
    dataDir,
    sqlite,
    wal: sqlite + '-wal',
    storage,
    sqliteExists: existsSync(sqlite),
    storageExists: existsSync(storage),
  }
}

/**
 * @param {{appData?:string}} [env]
 * @returns {{vaultPath:string|null, source:'open'|'single'|'ambiguous'|'none', candidates:string[]}}
 */
export function detectObsidianVault(env = {}) {
  const appData = env.appData ?? process.env.APPDATA
  if (!appData) return { vaultPath: null, source: 'none', candidates: [] }
  const file = join(appData, 'obsidian', 'obsidian.json')
  if (!existsSync(file)) return { vaultPath: null, source: 'none', candidates: [] }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return { vaultPath: null, source: 'none', candidates: [] }
  }
  const entries = Object.values(parsed?.vaults ?? {}).filter((v) => v && typeof v.path === 'string' && v.path.trim())
  const paths = entries.map((v) => v.path.trim()).filter((p) => existsSync(p))
  if (paths.length === 0) return { vaultPath: null, source: 'none', candidates: [] }
  const opened = entries.filter((v) => v.open === true && typeof v.path === 'string' && existsSync(v.path.trim()))
  if (opened.length === 1) return { vaultPath: opened[0].path.trim(), source: 'open', candidates: paths }
  if (opened.length > 1) return { vaultPath: null, source: 'ambiguous', candidates: opened.map((v) => v.path.trim()) }
  if (paths.length === 1) return { vaultPath: paths[0], source: 'single', candidates: paths }
  return { vaultPath: null, source: 'ambiguous', candidates: paths }
}

/** 结构判据：像不像我们认为的那套库（四区 + .dsh）。 */
export function looksLikeKnowledgeVault(path) {
  if (!path || !existsSync(path)) return false
  return existsSync(join(path, '01Knowledge'))
    && existsSync(join(path, '02Literature'))
    && existsSync(join(path, '.dsh'))
}

/** 向量目录（库内可见，用户要求命名为 04Embedded-vector）。 */
export const VECTOR_DIR = '04Embedded-vector'

/** 向量索引目录：`<vault>/04Embedded-vector/<model>-<dim>`。 */
export function vectorIndexPath(vaultPath, model, dim) {
  const slug = String(model ?? 'model').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'model'
  return join(vaultPath, VECTOR_DIR, slug + '-' + String(dim ?? 0))
}
