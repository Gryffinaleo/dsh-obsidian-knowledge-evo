import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { inspectVault } from '../dist/library/vault-check.js'

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), 'vault-check-' + prefix + '-'))
}

function write(file, content) {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content, 'utf8')
}

/** 造一个“完整可用”的库：Obsidian 标志 + 骨架 + 镜像笔记 + bib + 一致的向量索引 + 运行期状态。 */
function makeVault(root, options = {}) {
  const opts = {
    obsidian: true,
    skeleton: true,
    literature: 2,
    bib: true,
    index: true,
    indexConsistent: true,
    runtime: true,
    ...options,
  }
  if (opts.obsidian) write(join(root, '.obsidian', 'app.json'), '{}\n')
  if (opts.skeleton) {
    for (const name of ['00Projects', '01Knowledge', '02Literature', '03Reference', '04Embedded-vector']) {
      mkdirSync(join(root, name), { recursive: true })
    }
  }
  for (let i = 0; i < opts.literature; i += 1) {
    write(join(root, '02Literature', 'note-' + i + '.md'), '# note ' + i + '\n')
  }
  if (opts.bib) {
    write(join(root, '03Reference', 'library.bib'),
      '@article{keyA,\n  title={A}\n}\n\n@article{keyB,\n  title={B}\n}\n')
  }
  if (opts.runtime) {
    write(join(root, '.dsh', 'runtime', 'library', 'library-state.json'),
      JSON.stringify({ docs: { A: {}, B: {} }, pendingEvents: 0 }))
    write(join(root, '04Embedded-vector', 'docs.jsonl'),
      JSON.stringify({ docId: 'A' }) + '\n' + JSON.stringify({ docId: 'B' }) + '\n')
  }
  if (opts.index) {
    const dir = join(root, '04Embedded-vector', 'bge-m3-latest-4')
    const count = 2
    const dim = 4
    write(join(dir, 'meta.json'), JSON.stringify({ model: 'bge-m3:latest', dim, count, updatedAt: '2026-11-19T00:00:00Z' }))
    write(join(dir, 'chunks.jsonl'), JSON.stringify({ id: 1 }) + '\n' + JSON.stringify({ id: 2 }) + '\n')
    const bytes = opts.indexConsistent ? count * dim * 4 : count * dim * 4 - 4
    writeFileSync(join(dir, 'vectors.f32'), Buffer.alloc(bytes))
  }
  return root
}

test('inspectVault：完整库 → 通过，报告骨架/镜像/引用/索引/写权限', () => {
  const root = makeVault(tempDir('ok'))
  try {
    const report = inspectVault(root, { embedModel: 'bge-m3:latest', probeWrite: true })
    assert.equal(report.ok, true)
    assert.equal(report.summary.error, 0)
    assert.equal(report.stats.literatureNotes, 2)
    assert.equal(report.stats.bibEntries, 2)
    assert.equal(report.stats.runtimeState, true)
    assert.equal(report.stats.indexedDocs, 2)
    assert.equal(report.index.model, 'bge-m3:latest')
    assert.equal(report.index.dim, 4)
    assert.equal(report.index.count, 2)
    const ids = report.checks.map(item => item.id)
    for (const id of ['exists', 'obsidian', 'skeleton', 'literature', 'bib', 'runtime', 'state', 'index', 'writable']) {
      assert.ok(ids.includes(id), '缺少检查项 ' + id)
    }
    assert.equal(report.checks.find(item => item.id === 'obsidian').level, 'ok')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('inspectVault：普通文件夹 → 错误（不是 Obsidian 库），且索引缺失只是 warn', () => {
  const root = tempDir('plain')
  try {
    mkdirSync(join(root, 'random'), { recursive: true })
    write(join(root, 'random', 'a.md'), '# a\n')
    const report = inspectVault(root)
    assert.equal(report.ok, false)
    const obsidian = report.checks.find(item => item.id === 'obsidian')
    assert.equal(obsidian.level, 'error')
    assert.match(obsidian.detail, /\.obsidian/)
    assert.equal(report.checks.find(item => item.id === 'index').level, 'warn')
    // 骨架缺 5/5 → 结构不像知识库
    assert.equal(report.checks.find(item => item.id === 'skeleton').level, 'error')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('inspectVault：缺个别目录/镜像为空 → 只提醒，不阻断保存', () => {
  const root = makeVault(tempDir('warn'), { skeleton: false, literature: 0, bib: false, index: false, runtime: false })
  try {
    // 只建 .obsidian + 02Literature，其余骨架缺 4 个 → 结构 error；这里改成缺 2 个验证 warn 分支。
    rmSync(join(root, '02Literature'), { recursive: true, force: true })
    for (const name of ['00Projects', '01Knowledge', '02Literature']) mkdirSync(join(root, name), { recursive: true })
    const report = inspectVault(root, { probeWrite: false })
    assert.equal(report.ok, true)
    assert.ok(report.summary.error === 0)
    const skeleton = report.checks.find(item => item.id === 'skeleton')
    assert.equal(skeleton.level, 'warn')
    assert.match(skeleton.detail, /03Reference|04Embedded-vector/)
    assert.equal(report.checks.find(item => item.id === 'literature').level, 'warn')
    assert.equal(report.checks.find(item => item.id === 'bib').level, 'warn')
    assert.equal(report.checks.find(item => item.id === 'index').level, 'warn')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('inspectVault：向量文件大小与 meta 不一致 → 报错（写到一半的索引）', () => {
  const root = makeVault(tempDir('badindex'), { indexConsistent: false })
  try {
    const report = inspectVault(root, { probeWrite: false })
    assert.equal(report.ok, false)
    const index = report.checks.find(item => item.id === 'index')
    assert.equal(index.level, 'error')
    assert.match(index.detail, /不一致/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('inspectVault：索引模型与当前设置不一致 → 报错（提示需重建索引）', () => {
  const root = makeVault(tempDir('model'))
  try {
    const report = inspectVault(root, { embedModel: 'other-model:latest', probeWrite: false })
    assert.equal(report.ok, false)
    const index = report.checks.find(item => item.id === 'index')
    assert.equal(index.level, 'error')
    assert.match(index.detail, /索引模型/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('inspectVault：相对路径 → 仍可检测，但提醒改绝对路径（其它工作区才找得到同一个库）', () => {
  // 在工作目录下建一个相对路径可解析的库，再传它的目录名（相对路径）。
  const root = mkdtempSync(join(process.cwd(), '.rel-vault-'))
  try {
    makeVault(root)
    const report = inspectVault(basename(root), { probeWrite: false })
    const pathCheck = report.checks.find(item => item.id === 'path')
    assert.equal(pathCheck.level, 'warn')
    assert.match(pathCheck.detail, /绝对路径/)
    assert.equal(report.ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('inspectVault：Zotero 目录不存在 → 只提醒（不影响库本身）', () => {
  const root = makeVault(tempDir('zotero'))
  try {
    const report = inspectVault(root, { zoteroDataDir: join(root, 'no-zotero'), probeWrite: false })
    assert.equal(report.ok, true)
    const zotero = report.checks.find(item => item.id === 'zotero')
    assert.equal(zotero.level, 'warn')
    assert.match(zotero.detail, /不存在/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
