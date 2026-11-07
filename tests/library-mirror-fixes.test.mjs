import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { refKey } from '../dist/library/zotero.js'
import { previousRecordFor } from '../dist/library/sync.js'
import { mirrorMetadataForBackfill } from '../dist/library/controller.js'
import { backfillDocMetadata, indexFingerprint, readDocs, upsertDocs } from '../dist/library/index-store.js'
import { CHUNKER_VERSION, needsIndexWork, supplementaryDocId, supplementarySkipReason, supplementaryTargets } from '../dist/library/pipeline.js'
import { mergeStatusBlock, renderIndexStatus, STATUS_BEGIN, STATUS_END, updateNoteStatus } from '../dist/library/note-status.js'
import { queueSummary } from '../dist/library/ui.js'
import { resolveLibrarySettings } from '../dist/library/settings.js'

function tempDir(tag) {
  return mkdtempSync(join(tmpdir(), 'oke-fix-' + tag + '-'))
}

test('refKey：剥掉 Zotero 10+ 的 ?server= 查询串与锚点', () => {
  assert.equal(refKey('zotero://user/0/item/AI99MSH8?server=ICDn2CNbO6WK'), 'AI99MSH8')
  assert.equal(refKey('zotero://user/0/attachment/BYG4ABCD?server=ICDn2CNbO6WK'), 'BYG4ABCD')
  assert.equal(refKey('zotero://group/123/item/KEY12345?server=abc#anchor'), 'KEY12345')
  assert.equal(refKey('zotero://user/0/item/KEY12345'), 'KEY12345')
  // 非法形状返回空串：调用方按"取不到 key"处理，绝不把查询串拼进 storage 路径。
  assert.equal(refKey(''), '')
  assert.equal(refKey('not-a-ref'), '')
  assert.equal(refKey('zotero://user/0/item/KEY12345?server=abc&extra=1'), 'KEY12345')
})

test('previousRecordFor：主附件 key 命中优先，条目换附件时按 itemKey 兜底', () => {
  const docs = {
    MAINAAAA: { itemKey: 'ITEMAAAA', mainPdf: 'x', notePath: '02Literature/a.md' },
  }
  assert.equal(previousRecordFor(docs, 'ITEMAAAA')?.notePath, '02Literature/a.md')
  assert.equal(previousRecordFor(docs, 'ITEMAAAA')?.itemKey, 'ITEMAAAA')
  assert.equal(previousRecordFor(docs, 'ITEMAAAA', 'MAINAAAA')?.itemKey, 'ITEMAAAA')
  assert.equal(previousRecordFor({}, 'NOPE0000'), null)
})

test('mirrorMetadataForBackfill：只带"已经有笔记"的条目', () => {
  const metadata = mirrorMetadataForBackfill({
    MAINAAAA: { itemKey: 'ITEMAAAA', citekey: 'wu2025', title: 'T', author: 'Wu', year: '2025', notePath: '02Literature/a.md', pdfStem: 'a' },
    MAINBBBB: { itemKey: 'ITEMBBBB', title: '没有笔记', notePath: '' },
  })
  assert.deepEqual(Object.keys(metadata), ['MAINAAAA'])
  assert.equal(metadata.MAINAAAA.notePath, '02Literature/a.md')
  assert.equal(metadata.MAINAAAA.itemKey, 'ITEMAAAA')
})

test('backfillDocMetadata：只更新既有条目，不新增、不动指纹', () => {
  const base = tempDir('backfill')
  try {
    upsertDocs(base, [{ docId: 'MAINAAAA', fingerprint: 'fp1', chunks: 10 }])
    const result = backfillDocMetadata(base, {
      MAINAAAA: { citekey: 'wu2025', notePath: '02Literature/a.md', itemKey: 'ITEMAAAA', title: 'T' },
      MAINBBBB: { notePath: '02Literature/b.md' },
    })
    assert.equal(result.updated, 1)
    assert.deepEqual(result.missing, ['MAINBBBB'])
    const docs = readDocs(base)
    assert.equal(docs.length, 1)
    assert.equal(docs[0].fingerprint, 'fp1')
    assert.equal(docs[0].notePath, '02Literature/a.md')
    assert.equal(docs[0].citekey, 'wu2025')
    // 再次回填同一份数据：没有变化，不重写（updated=0）
    assert.equal(backfillDocMetadata(base, { MAINAAAA: { notePath: '02Literature/a.md', citekey: 'wu2025', itemKey: 'ITEMAAAA' } }).updated, 0)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('needsIndexWork：无记录/欠 OCR 要做，指纹与 size+mtime 都没变才跳过', () => {
  const dir = tempDir('needs')
  try {
    const pdf = join(dir, 'a.pdf')
    writeFileSync(pdf, 'pdf-bytes', 'utf8')
    const info = statSync(pdf)
    const settings = { embedModel: 'bge-m3:latest' }
    const expected = indexFingerprint({ pdfSha1: 'sha1', chunker: CHUNKER_VERSION, model: settings.embedModel })
    const previous = { pdfSha1: 'sha1', fingerprint: expected, pdfSize: info.size, pdfMtimeMs: info.mtimeMs, needsOcr: 0 }
    assert.equal(needsIndexWork({ pdfPath: pdf }, null, settings), true)
    assert.equal(needsIndexWork({ pdfPath: pdf }, { ...previous, needsOcr: 3 }, settings), true)
    assert.equal(needsIndexWork({ pdfPath: pdf }, previous, settings), false)
    assert.equal(needsIndexWork({ pdfPath: pdf }, { ...previous, fingerprint: 'other' }, settings), true)
    assert.equal(needsIndexWork({ pdfPath: join(dir, 'missing.pdf') }, previous, settings), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('queueSummary：全库/已索引/待处理/待 OCR/未镜像各自口径不混', () => {
  const docs = [
    { docId: 'A', fingerprint: 'f', needsOcr: 0 },
    { docId: 'B', fingerprint: 'f', needsOcr: 4 },
    { docId: 'C', fingerprint: 'f', needsOcr: 6 },
    { docId: 'D' },
  ]
  const controller = {
    indexDocs: () => [{ docId: 'A' }, { docId: 'B' }, { docId: 'C' }, { docId: 'D' }, { docId: 'E' }],
    state: () => ({ docs: { A: { mainPdf: 'x' }, B: { mainPdf: 'y' }, E: { hasPdf: false } } }),
  }
  const queue = queueSummary(controller, docs, { pendingDocs: 2, pendingPages: 10 })
  assert.equal(queue.totalDocs, 5)
  assert.equal(queue.indexedDocs, 3)
  assert.equal(queue.notIndexedDocs, 2)
  assert.equal(queue.pendingOcrDocs, 2)
  assert.equal(queue.pendingOcrPages, 10)
  assert.equal(queue.remainingDocs, 4)
  assert.equal(queue.mirrorDocs, 2)
  assert.equal(queue.mirrorMissing, 3)
})

test('renderIndexStatus：未索引 / 待 OCR / 已索引三种状态一眼可辨，且带补充材料计数', () => {
  assert.match(renderIndexStatus(null), /未索引/)
  const waiting = renderIndexStatus({ fingerprint: 'f', pages: 100, textPages: 40, ocrPages: 20, needsOcr: 60, chunks: 12 })
  assert.match(waiting, /待 OCR 60\/100 页/)
  assert.match(waiting, /向量块：12/)
  const done = renderIndexStatus({ fingerprint: 'f', pages: 100, textPages: 91, ocrPages: 9, needsOcr: 0, chunks: 88, indexedAt: '2026-11-07T01:00:00.000Z' })
  assert.match(done, /状态：已索引/)
  assert.match(done, /索引时间：2026-11-07T01:00:00\.000Z/)
  const withSupp = renderIndexStatus({ fingerprint: 'f', pages: 10, needsOcr: 0 }, { suppDone: 2, suppTotal: 3 })
  assert.match(withSupp, /补充材料：2\/3 已入库/)
})

test('mergeStatusBlock / updateNoteStatus：只替换状态块，块外内容一字不动', () => {
  const vault = tempDir('vault')
  try {
    const notePath = '02Literature/a.md'
    mkdirSync(join(vault, '02Literature'), { recursive: true })
    writeFileSync(join(vault, notePath), '# a\n\n正文不能动。\n', 'utf8')
    const first = updateNoteStatus(vault, notePath, '## 索引状态\n\n- 状态：未索引')
    assert.equal(first.updated, true)
    let text = readFileSync(join(vault, notePath), 'utf8')
    assert.match(text, /正文不能动。/)
    assert.ok(text.includes(STATUS_BEGIN) && text.includes(STATUS_END))
    // 第二次相同内容：不重写
    assert.equal(updateNoteStatus(vault, notePath, '## 索引状态\n\n- 状态：未索引').updated, false)
    // 更新状态：仍保留正文
    assert.equal(updateNoteStatus(vault, notePath, '## 索引状态\n\n- 状态：已索引').updated, true)
    text = readFileSync(join(vault, notePath), 'utf8')
    assert.match(text, /状态：已索引/)
    assert.match(text, /正文不能动。/)
    // 没有笔记时不创建文件
    assert.equal(updateNoteStatus(vault, '02Literature/missing.md', 'x').updated, false)
    // 纯函数：块外内容保留
    const merged = mergeStatusBlock('前言\n\n<!-- ls:status:begin -->\n旧\n<!-- ls:status:end -->\n\n后记\n', '新')
    assert.match(merged.content, /前言/)
    assert.match(merged.content, /后记/)
    assert.match(merged.content, /新/)
    assert.doesNotMatch(merged.content, /旧/)
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})

test('补充材料目标：只收可解析类型，视频与 Zotero 缓存明确跳过', () => {
  assert.equal(supplementarySkipReason({ rel: '02Literature/Supplementary/a.md' }), null)
  assert.equal(supplementarySkipReason({ rel: '02Literature/Supplementary/a.docx' }), null)
  assert.match(String(supplementarySkipReason({ rel: '02Literature/Supplementary/a.mp4' })), /暂不支持/)
  assert.match(String(supplementarySkipReason({ rel: '02Literature/Supplementary/.zotero-ft-cache' })), /暂不支持/)
  assert.equal(supplementaryDocId('MAINAAAA', 3), 'MAINAAAA-s03')
  const targets = supplementaryTargets({
    docId: 'MAINAAAA',
    supplementary: [
      { rel: '02Literature/Supplementary/a.md', num: 1, kind: 'copy' },
      { rel: '02Literature/Supplementary/b.mp4', num: 2, kind: 'copy' },
      { rel: '02Literature/Supplementary/c.docx', num: 3, kind: 'copy' },
    ],
  })
  assert.deepEqual(targets.map(item => item.docId), ['MAINAAAA-s01', 'MAINAAAA-s03'])
  assert.deepEqual(targets.map(item => item.rel), ['02Literature/Supplementary/a.md', '02Literature/Supplementary/c.docx'])
})

test('progressSnapshot：stopped/paused 是独立状态，队列位置与扫描位置分开透传', async () => {
  const { progressSnapshot } = await import('../dist/library/ui.js')
  const dir = tempDir('progress')
  try {
    writeFileSync(join(dir, 'progress.json'), JSON.stringify({
      state: 'stopped',
      docId: 'MAINAAAA',
      docIndex: 6,
      docTotal: 371,
      queueIndex: 2,
      queueTotal: 9,
      phase: 'stopped',
      pages: { done: 167, total: 537, ocrDone: 166, ocrTotal: 536 },
      updatedAt: new Date().toISOString(),
    }), 'utf8')
    const snapshot = progressSnapshot({ busy: null }, dir)
    assert.equal(snapshot.state, 'stopped')
    assert.equal(snapshot.queueIndex, 2)
    assert.equal(snapshot.queueTotal, 9)
    assert.equal(snapshot.docTotal, 371)
    writeFileSync(join(dir, 'progress.json'), JSON.stringify({ state: 'paused', docId: 'X', phase: 'start' }), 'utf8')
    assert.equal(progressSnapshot({ busy: null }, dir).state, 'paused')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('控制器：没有任务时 stop 是空操作；pause/resume 只改自动同步状态文件', async () => {
  const { createLibraryController } = await import('../dist/library/controller.js')
  const { readState } = await import('../dist/library/state.js')
  const vault = tempDir('ctrl')
  try {
    const libraryDir = join(vault, '.dsh', 'runtime', 'library')
    const controller = createLibraryController({
      ctx: {},
      vaultPath: vault,
      libraryDir,
      settings: { zoteroDataDir: '', embedModel: 'bge-m3:latest', ocrModel: 'deepseek-ocr:latest', ollamaBaseUrl: 'http://127.0.0.1:1' },
    })
    assert.deepEqual(controller.stop(), { stopped: false, busy: null })
    assert.equal(readState(libraryDir).paused, false)
    const paused = controller.pause()
    assert.equal(paused.paused, true)
    assert.equal(readState(libraryDir).paused, true)
    const resumed = controller.resume()
    assert.equal(resumed.paused, false)
    assert.equal(readState(libraryDir).paused, false)
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})

test('buildSnapshot.queue：真实 controller.indexDocs() 参与口径（不是只数 docs.jsonl）', async () => {
  const { buildSnapshot } = await import('../dist/library/ui.js')
  const vault = tempDir('snap')
  try {
    const libraryDir = join(vault, '.dsh', 'runtime', 'library')
    const baseDir = join(vault, '04Embedded-vector')
    mkdirSync(libraryDir, { recursive: true })
    mkdirSync(baseDir, { recursive: true })
    const controller = {
      vaultPath: vault,
      libraryDir,
      baseDir,
      busy: null,
      state: () => ({ paused: false, docs: { A: { mainPdf: 'x' } } }),
      indexDocs: () => [{ docId: 'A' }, { docId: 'B' }, { docId: 'C' }],
      settings: resolveLibrarySettings({ ollamaBaseUrl: 'http://127.0.0.1:1' }, { vaultPath: vault, zoteroDataDir: '' }),
    }
    const snapshot = await buildSnapshot(controller)
    assert.equal(snapshot.queue.totalDocs, 3)
    assert.equal(snapshot.queue.mirrorDocs, 1)
    assert.equal(snapshot.queue.mirrorMissing, 2)
    assert.equal(snapshot.queue.remainingDocs, 3)
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})
