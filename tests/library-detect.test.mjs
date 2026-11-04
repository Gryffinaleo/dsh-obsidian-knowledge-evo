import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  parsePrefs, detectZoteroDataDir, zoteroPaths, detectObsidianVault,
  looksLikeKnowledgeVault, VECTOR_DIR, vectorIndexPath,
} from '../dist/library/detect.js'

function tmp() {
  return mkdtempSync(join(tmpdir(), 'evo-detect-'))
}

function writePrefs(root, profile, lines) {
  const dir = join(root, 'Zotero', 'Zotero', 'Profiles', profile)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'prefs.js'), lines.join('\n'), 'utf8')
  return dir
}

test('parsePrefs 解析字符串/布尔/数字字面量', () => {
  const prefs = parsePrefs([
    'user_pref("extensions.zotero.dataDir", "E:\\\\Zotero-Database\\\\Papers");',
    'user_pref("extensions.zotero.useDataDir", true);',
    'user_pref("a.b", 42);',
    'user_pref("noise", false);',
  ].join('\n'))
  assert.equal(prefs.get('extensions.zotero.dataDir'), 'E:\\Zotero-Database\\Papers')
  assert.equal(prefs.get('extensions.zotero.useDataDir'), true)
  assert.equal(prefs.get('a.b'), 42)
  assert.equal(prefs.get('noise'), false)
})

test('自定义 dataDir 生效时返回 prefs 来源', () => {
  const root = tmp()
  const home = tmp()
  writePrefs(root, 'abc.default', [
    'user_pref("extensions.zotero.dataDir", "D:\\\\Lib\\\\Papers");',
    'user_pref("extensions.zotero.useDataDir", true);',
  ])
  const got = detectZoteroDataDir({ appData: root, home })
  assert.equal(got.dataDir, 'D:\\Lib\\Papers')
  assert.equal(got.source, 'prefs')
  assert.equal(got.profile, 'abc.default')
})

test('未启用自定义目录时回退到 <home>/Zotero', () => {
  const root = tmp()
  const home = tmp()
  writePrefs(root, 'abc.default', ['user_pref("extensions.zotero.useDataDir", false);'])
  const got = detectZoteroDataDir({ appData: root, home })
  assert.equal(got.dataDir, join(home, 'Zotero'))
  assert.equal(got.source, 'default')
})

test('多个 profile 取 prefs.js 最新者', () => {
  const root = tmp()
  const home = tmp()
  writePrefs(root, 'old.default', ['user_pref("extensions.zotero.useDataDir", false);'])
  const newer = writePrefs(root, 'new.default', [
    'user_pref("extensions.zotero.dataDir", "E:\\\\New");',
    'user_pref("extensions.zotero.useDataDir", true);',
  ])
  // 让 new.default 的 prefs.js 明确更新
  const file = join(newer, 'prefs.js')
  writeFileSync(file, 'user_pref("extensions.zotero.dataDir", "E:\\\\New");\nuser_pref("extensions.zotero.useDataDir", true);\n', 'utf8')
  const got = detectZoteroDataDir({ appData: root, home })
  assert.equal(got.dataDir, 'E:\\New')
})

test('没有 Zotero profile 时返回 none', () => {
  const got = detectZoteroDataDir({ appData: tmp(), home: tmp() })
  assert.equal(got.dataDir, null)
  assert.equal(got.source, 'none')
})

test('zoteroPaths 拼接 sqlite/wal/storage', () => {
  const p = zoteroPaths('E:/Lib/Papers')
  assert.ok(p.sqlite.endsWith('zotero.sqlite'))
  assert.ok(p.wal.endsWith('zotero.sqlite-wal'))
  assert.ok(p.storage.endsWith('storage'))
  assert.equal(p.sqliteExists, false)
})

test('Obsidian：优先 open:true 的库', () => {
  const root = tmp()
  const v1 = tmp()
  const v2 = tmp()
  mkdirSync(join(root, 'obsidian'), { recursive: true })
  writeFileSync(join(root, 'obsidian', 'obsidian.json'), JSON.stringify({
    vaults: { a: { path: v1, open: false }, b: { path: v2, open: true } },
  }), 'utf8')
  const got = detectObsidianVault({ appData: root })
  assert.equal(got.vaultPath, v2)
  assert.equal(got.source, 'open')
})

test('Obsidian：只有一个库时直接用', () => {
  const root = tmp()
  const v = tmp()
  mkdirSync(join(root, 'obsidian'), { recursive: true })
  writeFileSync(join(root, 'obsidian', 'obsidian.json'), JSON.stringify({ vaults: { a: { path: v } } }), 'utf8')
  const got = detectObsidianVault({ appData: root })
  assert.equal(got.vaultPath, v)
  assert.equal(got.source, 'single')
})

test('Obsidian：多个且都未打开判为歧义', () => {
  const root = tmp()
  const a = tmp()
  const b = tmp()
  mkdirSync(join(root, 'obsidian'), { recursive: true })
  writeFileSync(join(root, 'obsidian', 'obsidian.json'), JSON.stringify({
    vaults: { a: { path: a }, b: { path: b } },
  }), 'utf8')
  const got = detectObsidianVault({ appData: root })
  assert.equal(got.vaultPath, null)
  assert.equal(got.source, 'ambiguous')
  assert.equal(got.candidates.length, 2)
})

test('Obsidian：没有配置文件时返回 none', () => {
  const got = detectObsidianVault({ appData: tmp() })
  assert.equal(got.vaultPath, null)
  assert.equal(got.source, 'none')
})

test('库结构判据与向量目录命名', () => {
  const vault = tmp()
  assert.equal(looksLikeKnowledgeVault(vault), false)
  mkdirSync(join(vault, '01Knowledge'))
  mkdirSync(join(vault, '02Literature'))
  mkdirSync(join(vault, '.dsh'))
  assert.equal(looksLikeKnowledgeVault(vault), true)
  assert.equal(VECTOR_DIR, '04Embedded-vector')
  assert.ok(vectorIndexPath(vault, 'bge-m3:latest', 1024).includes(join('04Embedded-vector', 'bge-m3-latest-1024')))
})
