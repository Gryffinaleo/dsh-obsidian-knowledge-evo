import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  activeIndex,
  docsPath,
  indexFingerprint,
  listIndexes,
  readDocs,
  upsertDocs,
  writeDocs,
} from '../dist/library/index-store.js'
import { buildIndex, CHUNKER_VERSION, discoverStorageDocs, interpretersUnder, pythonCandidates, sha1File } from '../dist/library/pipeline.js'
import { Config, LIBRARY_DEFAULTS, resolveLibrarySettings, vectorBaseDir } from '../dist/library/settings.js'

function tempDir(tag) {
  return mkdtempSync(join(tmpdir(), 'lit-' + tag + '-'))
}

test('条目清单读写往返，损坏行被跳过', () => {
  const dir = tempDir('docs')
  try {
    assert.deepEqual(readDocs(dir), [])
    writeDocs(dir, [{ docId: 'A', title: '一' }, { docId: 'B', title: '二' }])
    assert.equal(readDocs(dir).length, 2)
    // 混入一行坏 JSON：整份清单仍可用，坏行被丢弃。
    writeFileSync(docsPath(dir), '{"docId":"A"}\n{{{\n{"docId":"C"}\n', 'utf8')
    const rows = readDocs(dir)
    assert.deepEqual(rows.map(row => row.docId), ['A', 'C'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('upsertDocs 按 docId 合并而不是整体替换', () => {
  const dir = tempDir('upsert')
  try {
    upsertDocs(dir, [{ docId: 'A', title: '旧', pages: 3 }])
    upsertDocs(dir, [{ docId: 'B', title: '新条目' }, { docId: 'A', pages: 9 }])
    const map = new Map(readDocs(dir).map(row => [row.docId, row]))
    assert.equal(map.get('A').title, '旧')
    assert.equal(map.get('A').pages, 9)
    assert.equal(map.get('B').title, '新条目')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('指纹对 PDF 内容、分块器版本、嵌入模型都敏感', () => {
  const base = indexFingerprint({ pdfSha1: 'aaa', chunker: 1, model: 'bge-m3:latest' })
  assert.equal(base, indexFingerprint({ pdfSha1: 'aaa', chunker: 1, model: 'bge-m3:latest' }))
  assert.notEqual(base, indexFingerprint({ pdfSha1: 'bbb', chunker: 1, model: 'bge-m3:latest' }))
  assert.notEqual(base, indexFingerprint({ pdfSha1: 'aaa', chunker: 2, model: 'bge-m3:latest' }))
  assert.notEqual(base, indexFingerprint({ pdfSha1: 'aaa', chunker: 1, model: 'other' }))
})

test('listIndexes / activeIndex 只认带 meta.json 的目录，并按更新时间取最新', () => {
  const dir = tempDir('idx')
  try {
    assert.deepEqual(listIndexes(dir), [])
    const older = join(dir, 'bge-m3-latest-1024')
    const newer = join(dir, 'bge-m3-latest-1024-alt')
    mkdirSync(older, { recursive: true })
    mkdirSync(newer, { recursive: true })
    writeFileSync(join(older, 'meta.json'), JSON.stringify({ model: 'bge-m3:latest', dim: 1024, count: 5, updatedAt: '2025-01-01', createdAt: '2025-01-01' }))
    writeFileSync(join(newer, 'meta.json'), JSON.stringify({ model: 'bge-m3:latest', dim: 1024, count: 7, updatedAt: '2025-06-01', createdAt: '2025-06-01' }))
    writeFileSync(join(older, 'vectors.f32'), Buffer.alloc(8 * 4))
    assert.equal(listIndexes(dir).length, 2)
    assert.equal(listIndexes(dir)[0].name, 'bge-m3-latest-1024-alt')
    assert.equal(activeIndex(dir, 'bge-m3:latest').dir, newer)
    assert.equal(activeIndex(dir, 'missing-model'), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('storage 目录发现：按 Attanger 文件名挑主 PDF，并按文件名去重', () => {
  const dir = tempDir('storage')
  try {
    const make = (key, files) => {
      const target = join(dir, key)
      mkdirSync(target, { recursive: true })
      for (const name of files) writeFileSync(join(target, name), 'x')
    }
    make('KEYAAA', ['Wu 等 - 2025 - Seeing what it looks like.pdf', 'Supplementary - 01 - data.xlsx'])
    make('KEYBBB', ['random scan.pdf'])
    make('KEYCCC', ['Wu 等 - 2025 - Seeing what it looks like.pdf'])
    mkdirSync(join(dir, 'NOPDF'), { recursive: true })
    writeFileSync(join(dir, 'NOPDF', 'notes.txt'), 'x')
    const docs = discoverStorageDocs(dir)
    assert.equal(docs.length, 2)
    assert.equal(docs[0].docId, 'KEYAAA')
    assert.equal(docs[0].title, 'Seeing what it looks like')
    assert.equal(docs[0].author, 'Wu 等')
    assert.equal(docs[0].year, '2025')
    // 没有 Attanger 命名的也照样收，标题退化成文件名主干。
    assert.ok(docs.some(doc => doc.pdfPath.endsWith('random scan.pdf')))
    assert.equal(discoverStorageDocs(join(dir, 'nope')).length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('python 探测：显式配置优先，conda 环境靠 site-packages 静态标记筛选', () => {
  const candidates = pythonCandidates({ pythonExe: 'C:/custom/python.exe' })
  assert.equal(candidates[0], 'C:/custom/python.exe')
  const dir = tempDir('conda')
  try {
    const envRoot = join(dir, 'envs', 'agent-env')
    mkdirSync(join(envRoot, 'Lib', 'site-packages', 'pymupdf'), { recursive: true })
    writeFileSync(join(envRoot, 'python.exe'), '')
    const bare = join(dir, 'envs', 'bare-env')
    mkdirSync(bare, { recursive: true })
    const found = interpretersUnder(dir)
    assert.equal(found.length, 1)
    assert.ok(found[0].endsWith(join('agent-env', 'python.exe')))
    assert.deepEqual(interpretersUnder(join(dir, 'missing')), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sha1File 对内容敏感且稳定', async () => {
  const dir = tempDir('sha')
  try {
    const file = join(dir, 'a.pdf')
    writeFileSync(file, 'abc')
    const first = await sha1File(file)
    assert.equal(first, await sha1File(file))
    writeFileSync(file, 'abd')
    assert.notEqual(first, await sha1File(file))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('设置解析：默认值、显式覆盖、范围收敛、自动发现回退', () => {
  const defaults = resolveLibrarySettings({}, { zoteroDataDir: '', vaultPath: 'E:/v' })
  assert.equal(defaults.ocrModel, LIBRARY_DEFAULTS.ocrModel)
  assert.equal(defaults.vaultPath, 'E:/v')
  assert.equal(defaults.vaultPathSource, 'detected')

  const explicit = resolveLibrarySettings({
    vaultPath: 'D:/vault',
    ocrModel: 'glm-ocr:latest',
    embedModel: 'bge-m3:latest',
    ollamaBaseUrl: 'http://127.0.0.1:11434/',
    ocrDpi: 220,
    ocrEnabled: false,
    chunkChars: 1200,
    debounceMs: 8000,
    autoSyncOnStart: false,
  }, { zoteroDataDir: 'E:/z', vaultPath: 'E:/v' })
  assert.equal(explicit.vaultPath, 'D:/vault')
  assert.equal(explicit.vaultPathSource, 'config')
  assert.equal(explicit.ocrModel, 'glm-ocr:latest')
  assert.equal(explicit.ollamaBaseUrl, 'http://127.0.0.1:11434')
  assert.equal(explicit.ocrDpi, 220)
  assert.equal(explicit.ocrEnabled, false)
  assert.equal(explicit.chunkChars, 1200)
  assert.equal(explicit.debounceMs, 8000)
  assert.equal(explicit.autoSyncOnStart, false)

  // 越界值退回默认值，而不是抛错。
  const clamped = resolveLibrarySettings({ ocrDpi: 5, chunkChars: 99999, debounceMs: -1 }, { zoteroDataDir: '', vaultPath: 'E:/v' })
  assert.equal(clamped.ocrDpi, LIBRARY_DEFAULTS.ocrDpi)
  assert.equal(clamped.chunkChars, LIBRARY_DEFAULTS.chunkChars)
  assert.equal(clamped.debounceMs, LIBRARY_DEFAULTS.debounceMs)

  assert.equal(vectorBaseDir({ vaultPath: 'E:/v' }), join('E:/v', '04Embedded-vector'))
  assert.equal(vectorBaseDir({}), '')
  assert.throws(() => resolveLibrarySettings([], { zoteroDataDir: '', vaultPath: '' }), /config 必须是对象/)
})

test('Config 描述符可序列化成 JSON Schema，并通过 Standard Schema 校验', () => {
  const json = JSON.parse(JSON.stringify(Config))
  assert.equal(json.type, 'object')
  // Host 的配置投影读 toJSON()，必须是 properties 而不是内部 dict，否则该行显示 unsupported。
  assert.ok(json.properties.ocrModel)
  assert.ok(json.properties.embedModel)
  assert.equal(json.properties.ocrModel.type, 'string')
  assert.ok(String(json.properties.ocrModel.description).length > 10)
  assert.equal(json.additionalProperties, false)

  const ok = Config['~standard'].validate({ ocrModel: 'x', ocrDpi: 200 })
  assert.equal(ok.value.ocrModel, 'x')
  assert.equal(ok.value.ocrDpi, 200)
  const bad = Config['~standard'].validate('not-an-object')
  assert.ok(Array.isArray(bad.issues) && bad.issues.length === 1)
})

test('补 OCR 那一遍不会把 needsOcr>0 的文献当成已索引跳过', async () => {
  const dir = tempDir('ocrpending')
  const pdf = join(dir, 'x.pdf')
  try {
    writeFileSync(pdf, 'pdf', 'utf8')
    const info = statSync(pdf)
    const baseDir = join(dir, 'index')
    mkdirSync(baseDir, { recursive: true })
    writeDocs(baseDir, [{
      docId: 'A',
      pdfPath: pdf,
      pdfSha1: 'sha-a',
      pdfSize: info.size,
      pdfMtimeMs: info.mtimeMs,
      chunker: CHUNKER_VERSION,
      fingerprint: indexFingerprint({ pdfSha1: 'sha-a', chunker: CHUNKER_VERSION, model: 'bge-m3:latest' }),
      needsOcr: 12,
    }])
    const docs = [{ docId: 'A', pdfPath: pdf, title: 't' }]
    const settings = { embedModel: 'bge-m3:latest', ocrEnabled: false, pythonExe: join(dir, 'no-python') }

    // OCR 关掉的那一遍：指纹一致就跳过，不白跑。
    const off = await buildIndex({ docs, settings, runtime: {}, baseDir, pythonExe: settings.pythonExe })
    assert.equal(off.skipped, 1)
    assert.equal(off.processed, 0)

    // OCR 打开：必须重新处理一次。这里故意给一个不存在的解释器，处理失败即
    // 证明它没有被跳过——跳过的话 failed 会是 0。
    const on = await buildIndex({ docs, settings: { ...settings, ocrEnabled: true }, runtime: {}, baseDir, pythonExe: settings.pythonExe })
    assert.equal(on.skipped, 0)
    assert.equal(on.failed, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('limit 在"待办优先"排序之后截断，不会先按目录顺序切到已索引文献', async () => {
  const dir = tempDir('limit')
  const baseDir = join(dir, 'index')
  try {
    mkdirSync(baseDir, { recursive: true })
    const make = key => {
      const file = join(dir, key + '.pdf')
      writeFileSync(file, key, 'utf8')
      return file
    }
    const a = make('A')
    const b = make('B')
    const c = make('C')
    const infoOf = file => statSync(file)
    writeDocs(baseDir, [
      {
        docId: 'A', pdfPath: a, pdfSha1: 'sha-a', pdfSize: infoOf(a).size, pdfMtimeMs: infoOf(a).mtimeMs,
        chunker: CHUNKER_VERSION, needsOcr: 0,
        fingerprint: indexFingerprint({ pdfSha1: 'sha-a', chunker: CHUNKER_VERSION, model: 'bge-m3:latest' }),
      },
      {
        docId: 'B', pdfPath: b, pdfSha1: 'sha-b', pdfSize: infoOf(b).size, pdfMtimeMs: infoOf(b).mtimeMs,
        chunker: CHUNKER_VERSION, needsOcr: 5,
        fingerprint: indexFingerprint({ pdfSha1: 'sha-b', chunker: CHUNKER_VERSION, model: 'bge-m3:latest' }),
      },
      {
        docId: 'C', pdfPath: c, pdfSha1: 'sha-c', pdfSize: infoOf(c).size, pdfMtimeMs: infoOf(c).mtimeMs,
        chunker: CHUNKER_VERSION, needsOcr: 2,
        fingerprint: indexFingerprint({ pdfSha1: 'sha-c', chunker: CHUNKER_VERSION, model: 'bge-m3:latest' }),
      },
    ])
    const docs = [
      { docId: 'A', pdfPath: a, title: 'a' },
      { docId: 'B', pdfPath: b, title: 'b' },
      { docId: 'C', pdfPath: c, title: 'c' },
    ]
    const settings = { embedModel: 'bge-m3:latest', ocrEnabled: true, pythonExe: join(dir, 'no-python') }
    // 待办少（C=2 页）先处理，其次 B=5 页；A 没有待办，不在前两篇里。
    const result = await buildIndex({ docs, settings, runtime: {}, baseDir, pythonExe: settings.pythonExe, limit: 2 })
    assert.equal(result.total, 2)
    assert.equal(result.skipped, 0)
    assert.equal(result.failed, 2)
    assert.deepEqual(result.errors.map(item => item.docId).sort(), ['B', 'C'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
