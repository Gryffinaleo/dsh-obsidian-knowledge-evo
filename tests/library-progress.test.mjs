import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireLock, describeLock, isLockStale, readLock, releaseLock } from '../dist/library/lock.js'
import { countOcrCachePages, ocrSummary } from '../dist/library/ocr-stats.js'
import { canReuseExtract, EXTRACTOR_VERSION, orderDocsForIndex, parseEmbedProgress, parseProgressLines } from '../dist/library/pipeline.js'
import {
  appendProgressLog,
  createProgressWriter,
  formatProgressLine,
  progressLogPath,
  progressPath,
  readProgress,
} from '../dist/library/progress.js'
import { createTaskSlot } from '../dist/library/task-slot.js'

function tempDir(tag) {
  return mkdtempSync(join(tmpdir(), 'lit-progress-' + tag + '-'))
}

test('进度写入器：首次立即落盘、节流窗口内合并、flush 强制落盘', () => {
  const dir = tempDir('writer')
  try {
    const writer = createProgressWriter(dir, { throttleMs: 60000 })
    assert.equal(readProgress(dir), null)
    writer.update({ state: 'running', docId: 'AAAA', pages: { done: 1, total: 10 } })
    const first = readProgress(dir)
    assert.equal(first.docId, 'AAAA')
    assert.equal(first.state, 'running')
    assert.match(first.updatedAt, /^\d{4}-\d{2}-\d{2}T/)

    // 节流窗口内：内存里已更新，磁盘还没写
    writer.update({ docId: 'BBBB' })
    assert.equal(readProgress(dir).docId, 'AAAA')
    assert.equal(writer.current().docId, 'BBBB')

    writer.flush()
    assert.equal(readProgress(dir).docId, 'BBBB')

    // 坏文件按"没有进度"处理，不抛
    writeFileSync(progressPath(dir), '{{{', 'utf8')
    assert.equal(readProgress(dir), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('逐页日志：按天落文件、带时间戳、进度压成一行', () => {
  const dir = tempDir('log')
  try {
    const at = new Date('2026-11-05T04:40:11Z')
    appendProgressLog(dir, 'KCFYG7KU 第 55/972 页', at)
    const text = readFileSync(progressLogPath(dir, at), 'utf8')
    assert.match(text, /^\[04:40:11\] KCFYG7KU 第 55\/972 页/)
    const line = formatProgressLine({
      docId: 'KCFYG7KU',
      title: '无线电电子学计量',
      docIndex: 2,
      docTotal: 32,
      pages: { done: 55, total: 972 },
      lastPage: { no: 55, ocr: true, cached: false, seconds: 36.2 },
    })
    assert.match(line, /KCFYG7KU 无线电电子学计量/)
    assert.match(line, /\(2\/32\)/)
    assert.match(line, /第 55\/972 页/)
    assert.match(line, /OCR/)
    assert.match(line, /36\.2s/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('python 进度行解析：跨 chunk 拼接、坏行忽略、尾部留待下次', () => {
  const events = []
  const marker = '@@LIT_PROGRESS@@'
  const first = 'noise\n' + marker + '{"kind":"doc","pages":10,"ocrTotal":4}\n' + marker + '{"kind":"page","pa'
  const rest = parseProgressLines(first, event => events.push(event))
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'doc')
  assert.equal(rest, marker + '{"kind":"page","pa')
  const tail = parseProgressLines(rest + 'ge":3}\n', event => events.push(event))
  assert.equal(events.length, 2)
  assert.equal(events[1].page, 3)
  assert.equal(tail, '')
  // 半截 JSON 不让整次解析抛
  assert.doesNotThrow(() => parseProgressLines(marker + '{bad}\n', () => {}))
})

test('嵌入进度行解析：取最后一条、只认带方括号的 [embed]', () => {
  assert.deepEqual(
    parseEmbedProgress('[embed] 8/36 (22%) 3.1 块/秒\n[embed] 16/36 (44%) 3.2 块/秒\n'),
    { done: 16, total: 36 },
  )
  assert.equal(parseEmbedProgress('embed 8/36 (22%)'), null)
  assert.equal(parseEmbedProgress('无关输出'), null)
  assert.equal(parseEmbedProgress(''), null)
})

test('提取器版本：缺版本号或语义不符一律不复用旧 meta', () => {
  const wanted = { pdfSha1: 'abc', ocrMode: 'deepseek-ocr:latest' }
  assert.equal(canReuseExtract({ extractor: EXTRACTOR_VERSION, ...wanted }, wanted), true)
  assert.equal(canReuseExtract({ extractor: EXTRACTOR_VERSION - 1, ...wanted }, wanted), false)
  assert.equal(canReuseExtract({ pdfSha1: 'abc', ocrMode: 'deepseek-ocr:latest' }, wanted), false)
  assert.equal(canReuseExtract({ extractor: EXTRACTOR_VERSION, pdfSha1: 'other', ocrMode: 'deepseek-ocr:latest' }, wanted), false)
  assert.equal(canReuseExtract({ extractor: EXTRACTOR_VERSION, pdfSha1: 'abc', ocrMode: 'off' }, wanted), false)
  assert.equal(canReuseExtract(null, wanted), false)
})

test('待办排序：需要补 OCR 的文献在前、按待办页数升序，其余按 docId 排后面', () => {
  const docs = [{ docId: 'C' }, { docId: 'A' }, { docId: 'B' }, { docId: 'D' }]
  const previous = new Map([
    ['A', { needsOcr: 0 }],
    ['B', { needsOcr: 5 }],
    ['C', { needsOcr: 2 }],
    ['D', { needsOcr: 5 }],
  ])
  assert.deepEqual(orderDocsForIndex(docs, previous, {}).map(doc => doc.docId), ['C', 'B', 'D', 'A'])
  // OCR 关闭时不再按待办排，退回 docId
  assert.deepEqual(orderDocsForIndex(docs, previous, { ocrEnabled: false }).map(doc => doc.docId), ['A', 'B', 'C', 'D'])
})

test('任务槽：普通占位互斥，reentrant 可嵌套并恢复外层', () => {
  const slot = createTaskSlot()
  assert.equal(slot.busy, null)
  const outer = slot.claim('sync')
  assert.equal(outer.ok, true)
  assert.equal(slot.claim('index').ok, false)
  const inner = slot.claim('index', { reentrant: true })
  assert.equal(inner.ok, true)
  assert.equal(inner.previous, 'sync')
  assert.equal(slot.busy, 'index')
  slot.release(inner.previous)
  assert.equal(slot.busy, 'sync')
  slot.release(outer.previous)
  assert.equal(slot.busy, null)
})

test('索引锁：同一目录只允许一个持有者，释放后可再次获取', () => {
  const dir = tempDir('lock')
  try {
    const first = acquireLock(dir)
    assert.equal(first.ok, true)
    assert.equal(first.lock.pid, process.pid)
    const second = acquireLock(dir)
    assert.equal(second.ok, false)
    assert.match(second.error, /已有任务在跑/)
    assert.match(describeLock(first.lock), /pid /)
    // 别的 pid 不能释放这把锁
    assert.equal(releaseLock(dir, process.pid + 1), false)
    assert.equal(releaseLock(dir), true)
    assert.equal(readLock(dir), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('索引锁：锁龄超过 6 小时或 pid 已退出时接管', () => {
  const dir = tempDir('stale')
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'index.lock'), JSON.stringify({
      pid: 999999, host: 'other', startedAt: new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString(),
    }), 'utf8')
    assert.equal(isLockStale(readLock(dir)), true)
    const taken = acquireLock(dir)
    assert.equal(taken.ok, true)
    assert.equal(taken.lock.pid, process.pid)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OCR 统计：空缓存不算完成，待处理页来自 needsOcr', () => {
  const dir = tempDir('stats')
  try {
    mkdirSync(join(dir, 'ocr-cache'), { recursive: true })
    writeFileSync(join(dir, 'ocr-cache', 'a.md'), 'page text with real content', 'utf8')
    writeFileSync(join(dir, 'ocr-cache', 'b.md'), 'page text with real content', 'utf8')
    writeFileSync(join(dir, 'ocr-cache', 'empty.md'), '', 'utf8')
    writeFileSync(join(dir, 'ocr-cache', 'c.fail.json'), '{"attempts":1}', 'utf8')
    assert.equal(countOcrCachePages(dir), 2)
    const stats = ocrSummary(dir, [
      { needsOcr: 10, ocrFailed: 2, ocrSkipped: 1 },
      { needsOcr: 0 },
      { needsOcr: 5 },
    ])
    assert.deepEqual(stats, {
      donePages: 2,
      pendingPages: 15,
      pendingDocs: 2,
      failedPages: 2,
      givenUpPages: 1,
    })
    // 目录不存在时退化为 0，不抛
    assert.equal(countOcrCachePages(join(dir, 'missing')), 0)
    assert.equal(countOcrCachePages(''), 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
