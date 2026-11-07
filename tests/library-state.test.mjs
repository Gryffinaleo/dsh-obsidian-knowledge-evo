import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  STATE_VERSION, statePath, emptyState, readState, writeState, updateState,
  markEvent, describeState,
} from '../dist/library/state.js'

const dirs = []

/** 每个用例一个独立临时目录，避免碰真实用户目录；结束时统一清理。 */
function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'evo-state-'))
  dirs.push(dir)
  return dir
}

test.after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

test('emptyState：每次都是全新对象，默认未暂停', () => {
  const a = emptyState()
  const b = emptyState()
  assert.equal(a.version, STATE_VERSION)
  assert.equal(a.paused, false)
  assert.equal(a.pausedAt, null)
  assert.equal(a.pendingEvents, 0)
  assert.equal(a.lastEventAt, null)
  assert.equal(a.lastRunAt, null)
  assert.equal(a.lastRunResult, null)
  assert.deepEqual(a.docs, {})
  // 两次调用不共享 docs，避免调用方改一份污染另一份
  a.docs.X = { title: '污染' }
  assert.deepEqual(b.docs, {})
})

test('statePath：固定在 library-state.json', () => {
  const dir = tmp()
  assert.equal(statePath(dir), join(dir, 'library-state.json'))
})

test('readState：空目录返回默认状态且 paused===false', () => {
  const dir = tmp()
  const state = readState(dir)
  assert.deepEqual(state, emptyState())
  assert.equal(state.paused, false)
})

test('writeState → readState 往返一致', () => {
  const dir = tmp()
  const state = emptyState()
  state.docs.ABCD1234 = {
    citekey: 'Qian1980',
    title: '工程控制论',
    author: '钱',
    year: '1980',
    mainPdf: 'E:/Zotero/storage/ABCD1234/钱 - 1980 - 工程控制论.pdf',
    pdfSha1: 'da39a3ee5e6b4b0d3255bfef95601890afd80709',
    pages: 600,
    notePath: '02Literature/工程控制论.md',
    noteHash: 'h1',
    figures: ['02Literature/figures/工程控制论/p001-fig01.png'],
    supplementary: ['02Literature/Supplementary/Supplementary - 01 - 钱 - 1980 - 工程控制论.md'],
    indexedHash: null,
    updatedAt: '2025-11-04T10:00:00.000Z',
  }
  const written = writeState(dir, state)
  assert.equal(written, statePath(dir))
  assert.deepEqual(readState(dir), state)

  // 覆盖写（rename 覆盖已有文件）也要成立
  state.paused = true
  state.pausedAt = '2025-11-04T11:00:00.000Z'
  writeState(dir, state)
  const again = readState(dir)
  assert.equal(again.paused, true)
  assert.equal(again.pausedAt, '2025-11-04T11:00:00.000Z')
  assert.equal(again.docs.ABCD1234.pages, 600)
})

test('readState：损坏的 JSON 返回默认状态而不抛', () => {
  const dir = tmp()
  writeFileSync(statePath(dir), '{{{', 'utf8')
  assert.doesNotThrow(() => readState(dir))
  assert.deepEqual(readState(dir), emptyState())
  assert.equal(readState(dir).paused, false)
})

test('readState：版本不符时按默认状态处理', () => {
  const dir = tmp()
  writeFileSync(statePath(dir), JSON.stringify({ version: 99, paused: true, pendingEvents: 7 }), 'utf8')
  const state = readState(dir)
  assert.equal(state.version, STATE_VERSION)
  assert.equal(state.paused, false)
  assert.equal(state.pendingEvents, 0)
  assert.deepEqual(state.docs, {})
})

test('updateState：docs 按 docId 浅合并，不丢其他条目', () => {
  const dir = tmp()
  const seed = emptyState()
  seed.docs.AAAA1111 = { citekey: 'a', title: '旧标题', notePath: '02Literature/a.md', pages: 10 }
  seed.docs.BBBB2222 = { citekey: 'b', title: '另一条', notePath: '02Literature/b.md', pages: 20 }
  writeState(dir, seed)

  const next = updateState(dir, {
    paused: true,
    docs: { AAAA1111: { title: '新标题', indexedHash: 'h1' } },
  })
  assert.equal(next.paused, true)
  assert.equal(next.version, STATE_VERSION)
  // 补丁字段覆盖，未提及字段保留
  assert.equal(next.docs.AAAA1111.title, '新标题')
  assert.equal(next.docs.AAAA1111.citekey, 'a')
  assert.equal(next.docs.AAAA1111.pages, 10)
  assert.equal(next.docs.AAAA1111.indexedHash, 'h1')
  // 其他 docId 原样保留
  assert.equal(next.docs.BBBB2222.title, '另一条')
  assert.deepEqual(Object.keys(next.docs).sort(), ['AAAA1111', 'BBBB2222'])
  // 落盘结果与返回值一致
  assert.deepEqual(readState(dir), next)
})

test('updateState：新 docId 直接追加', () => {
  const dir = tmp()
  writeState(dir, emptyState())
  const next = updateState(dir, { docs: { CCCC3333: { title: '新增' } } })
  assert.equal(next.docs.CCCC3333.title, '新增')
  assert.equal(readState(dir).docs.CCCC3333.title, '新增')
})

test('markEvent：不改入参，暂停时累计 pendingEvents', () => {
  const state = emptyState()
  state.paused = true
  state.pausedAt = '2025-11-04T09:00:00.000Z'
  state.pendingEvents = 2
  const snapshot = JSON.stringify(state)

  const next = markEvent(state, '2025-11-04T10:00:00.000Z')
  assert.equal(JSON.stringify(state), snapshot, '入参被修改了')
  assert.notEqual(next, state)
  assert.equal(next.lastEventAt, '2025-11-04T10:00:00.000Z')
  assert.equal(next.pendingEvents, 3)
  assert.equal(next.paused, true)
  assert.equal(next.pausedAt, '2025-11-04T09:00:00.000Z')
})

test('markEvent：未暂停时只更新 lastEventAt', () => {
  const state = emptyState()
  const next = markEvent(state, '2025-11-04T10:00:00.000Z')
  assert.equal(next.lastEventAt, '2025-11-04T10:00:00.000Z')
  assert.equal(next.pendingEvents, 0)
  assert.equal(state.lastEventAt, null)
})

test('describeState：暂停自动同步与正常两种中文描述', () => {
  const paused = emptyState()
  paused.paused = true
  paused.pendingEvents = 3
  assert.match(describeState(paused), /^已暂停自动同步（待处理 3 次变更/)
  assert.match(describeState(paused), /停止当前任务/)

  const running = emptyState()
  running.lastRunAt = '2025-11-04T10:00:00'
  assert.equal(describeState(running), '自动同步已开启，上次同步 2025-11-04T10:00:00')

  assert.match(describeState(emptyState()), /^自动同步已开启/)
})
