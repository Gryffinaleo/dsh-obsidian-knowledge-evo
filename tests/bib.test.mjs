import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BIB_FILENAME,
  bibEntryKeys,
  bibRefsFingerprint,
  mergeBibBatches,
  syncBibtex,
  syncLibrary,
  writeBibtexToVault,
} from '../dist/library/sync.js'

function tempDir(tag) {
  return mkdtempSync(join(tmpdir(), 'litbib-' + tag + '-'))
}

const SAMPLE_BIB = [
  '@article{wu2025seeing,',
  '  title = {Seeing Is Believing},',
  '  author = {Wu, Yuwei},',
  '  year = {2025}',
  '}',
  '',
  '@inproceedings{li2024sar,',
  '  title = {SAR Imaging},',
  '  author = {Li, Ming},',
  '  year = {2024}',
  '}',
].join('\n')

function fakeReader(rows, options = {}) {
  const calls = { export: [] }
  return {
    calls,
    async listItems() {
      return {
        total: rows.length,
        items: rows.map(row => ({ ref: 'zotero://user/0/item/' + row.key, ...row.item })),
        nextOffset: null,
      }
    },
    async itemDetail(row) {
      return { ref: row.ref, itemType: 'journalArticle', title: 'T ' + row.ref }
    },
    async exportBibtex(refs, opts) {
      calls.export.push({ refs, opts })
      if (options.unsupported) return { unsupported: true, text: '', batches: 0 }
      if (options.throw) throw new Error('translator 挂了')
      return { unsupported: false, text: SAMPLE_BIB, batches: Math.ceil(refs.length / (opts?.batchSize || 50)) }
    },
  }
}

const rows = [
  { key: 'A1A1A1A1', item: { title: 'A', extra: 'Citation Key: wu2025seeing', citekey: 'wu2025seeing' } },
  { key: 'B2B2B2B2', item: { title: 'B', extra: 'Citation Key: li2024sar', citekey: 'li2024sar' } },
]

function mirror(record) {
  return async input => ({
    docId: record.docId,
    itemKey: record.itemKey,
    notePath: '02Literature/' + record.docId + '.md',
    noteWritten: true,
    ...record,
  })
}

test('bib 工具函数：键提取、分批合并、指纹稳定', () => {
  const keys = bibEntryKeys(SAMPLE_BIB)
  assert.deepEqual([...keys].sort(), ['li2024sar', 'wu2025seeing'])
  assert.equal(mergeBibBatches(['', ' @a{x,\n}\n', '@b{y,\n}']).startsWith('@a{x,'), true)
  assert.equal(mergeBibBatches([]), '')
  const first = bibRefsFingerprint([
    { ref: 'r1', citekey: 'a', title: 'T1', year: 2020, venue: 'V', itemType: 'journalArticle' },
    { ref: 'r2', citekey: 'b', title: 'T2', year: 2021, venue: 'V', itemType: 'journalArticle' },
  ])
  const reordered = bibRefsFingerprint([
    { ref: 'r2', citekey: 'b', title: 'T2', year: 2021, venue: 'V', itemType: 'journalArticle' },
    { ref: 'r1', citekey: 'a', title: 'T1', year: 2020, venue: 'V', itemType: 'journalArticle' },
  ])
  const changed = bibRefsFingerprint([
    { ref: 'r1', citekey: 'a', title: 'T1 改', year: 2020, venue: 'V', itemType: 'journalArticle' },
    { ref: 'r2', citekey: 'b', title: 'T2', year: 2021, venue: 'V', itemType: 'journalArticle' },
  ])
  assert.equal(first, reordered)
  assert.notEqual(first, changed)
  assert.match(first, /^[a-f0-9]{40}$/)
})

test('writeBibtexToVault：写 03Reference/library.bib，内容不变不动文件', () => {
  const vault = tempDir('write')
  try {
    const first = writeBibtexToVault(vault, SAMPLE_BIB)
    assert.equal(first.path, '03Reference/' + BIB_FILENAME)
    assert.equal(first.changed, true)
    assert.equal(first.entries, 2)
    const file = join(vault, '03Reference', BIB_FILENAME)
    assert.equal(readFileSync(file, 'utf8'), SAMPLE_BIB)
    const second = writeBibtexToVault(vault, SAMPLE_BIB)
    assert.equal(second.changed, false)
    assert.equal(existsSync(file + '.tmp'), false)
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})

test('syncLibrary：镜像完自动导出 bib（含头注释 / state.bib / citekey 匹配）', async () => {
  const vault = tempDir('sync-bib')
  const libraryDir = tempDir('sync-bib-lib')
  try {
    const reader = fakeReader(rows)
    const summary = await syncLibrary({
      reader,
      settings: { syncBib: true },
      vault,
      state: { docs: {} },
      libraryDir,
      mirrorItemImpl: mirror({ noteWritten: true, citekey: 'wu2025seeing' }),
    })
    assert.equal(reader.calls.export.length, 1)
    assert.equal(reader.calls.export[0].refs.length, 2)
    const bib = summary.bib
    assert.equal(bib.ok, true)
    assert.equal(bib.entries, 2)
    assert.equal(bib.path, '03Reference/' + BIB_FILENAME)
    assert.equal(bib.missingCites, 0)
    assert.equal(bib.notesWithoutCitekey, 0)
    const text = readFileSync(join(vault, '03Reference', BIB_FILENAME), 'utf8')
    assert.match(text, /^% BibTeX 由 dsh-obsidian-knowledge-evo/)
    assert.match(text, /@article\{wu2025seeing,/)
  } finally {
    rmSync(vault, { recursive: true, force: true })
    rmSync(libraryDir, { recursive: true, force: true })
  }
})

test('syncBibtex：指纹未变且文件在时跳过；force 强制重导', async () => {
  const vault = tempDir('skip')
  try {
    const refs = ['zotero://user/0/item/A1A1A1A1', 'zotero://user/0/item/B2B2B2B2']
    const fingerprint = 'f'.repeat(40)
    mkdirSync(join(vault, '03Reference'), { recursive: true })
    writeFileSync(join(vault, '03Reference', BIB_FILENAME), SAMPLE_BIB)
    const reader = fakeReader(rows)
    const skipped = await syncBibtex({
      reader, vault, refs, fingerprint, previous: { refsHash: fingerprint, entries: 2 }, docs: { A: { citekey: '' }, B: { citekey: 'wu2025seeing' } },
    })
    assert.equal(skipped.skipped, 'unchanged')
    assert.equal(skipped.notesWithoutCitekey, 1, '跳过大小时也要算出缺 citekey 的笔记数')
    assert.equal(reader.calls.export.length, 0)
    const forced = await syncBibtex({
      reader, vault, refs, fingerprint, previous: { refsHash: fingerprint, entries: 2 }, force: true, docs: {},
    })
    assert.equal(forced.ok, true)
    assert.equal(reader.calls.export.length, 1)
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})

test('syncBibtex：降级路径（无 export / 抛错 / 空结果）只返回失败摘要，不抛', async () => {
  const vault = tempDir('fallback')
  try {
    const refs = ['zotero://user/0/item/A1A1A1A1']
    const missing = await syncBibtex({ reader: { async listItems() {} }, vault, refs, fingerprint: 'x', docs: {} })
    assert.equal(missing.ok, false)
    assert.equal(missing.skipped, 'unsupported')
    const thrown = await syncBibtex({ reader: fakeReader(rows, { throw: true }), vault, refs, fingerprint: 'x', docs: {} })
    assert.equal(thrown.ok, false)
    assert.equal(thrown.skipped, 'error')
    assert.match(thrown.error, /translator/)
    const unsupported = await syncBibtex({ reader: fakeReader(rows, { unsupported: true }), vault, refs, fingerprint: 'x', docs: {} })
    assert.equal(unsupported.ok, false)
    assert.equal(unsupported.skipped, 'unsupported')
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})

test('syncLibrary：dry-run 不导出、被停止不导出、关掉 syncBib 不导出', async () => {
  const cases = [
    { tag: 'dry', settings: { syncBib: true }, dryRun: true, shouldStop: undefined },
    { tag: 'stopped', settings: { syncBib: true }, dryRun: false, shouldStop: () => true },
    { tag: 'off', settings: { syncBib: false }, dryRun: false, shouldStop: undefined },
  ]
  for (const item of cases) {
    const vault = tempDir('noexport-' + item.tag)
    try {
      const reader = fakeReader(rows)
      const summary = await syncLibrary({
        reader,
        settings: item.settings,
        vault,
        state: { docs: {} },
        libraryDir: tempDir('noexport-lib-' + item.tag),
        dryRun: item.dryRun,
        shouldStop: item.shouldStop,
        mirrorItemImpl: mirror({ noteWritten: true }),
      })
      assert.equal(reader.calls.export.length, 0, item.tag + ' 不该导出')
      assert.ok(summary.bib && typeof summary.bib === 'object', item.tag + ' 应有 bib 摘要')
      assert.equal(existsSync(join(vault, '03Reference', BIB_FILENAME)), false)
    } finally {
      rmSync(vault, { recursive: true, force: true })
    }
  }
})
