import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isInterestingPath, createDebouncer, watchZotero } from '../dist/library/watch.js'

/**
 * 假计时器 + 假时钟：用纯逻辑推进时间，测试不需要真实 sleep。
 * 定时器按 due 顺序触发，与真实事件循环的先后关系一致。
 */
function fakeTimers() {
  let nowMs = 0
  let nextId = 1
  const timers = new Map()
  return {
    now: () => nowMs,
    setTimer(fn, ms) {
      const id = nextId
      nextId += 1
      timers.set(id, { fn, due: nowMs + ms })
      return id
    },
    clearTimer(id) {
      timers.delete(id)
    },
    advance(ms) {
      const target = nowMs + ms
      for (;;) {
        let pick = null
        for (const [id, timer] of timers) {
          if (timer.due <= target && (pick === null || timer.due < pick.timer.due)) pick = { id, timer }
        }
        if (pick === null) break
        timers.delete(pick.id)
        nowMs = pick.timer.due
        pick.timer.fn()
      }
      nowMs = target
    },
    size: () => timers.size,
  }
}

test('isInterestingPath：sqlite 三件套与 storage 附件命中', () => {
  for (const rel of [
    'zotero.sqlite',
    'zotero.sqlite-wal',
    'zotero.sqlite-shm',
    'sub/zotero.sqlite', // sqlite 匹配文件名，任意层级
    'storage/ABCD/foo.pdf',
    'storage\\ABCD\\foo.pdf', // 反斜杠归一后仍命中
  ]) {
    assert.equal(isInterestingPath(rel), true, rel)
  }
})

test('isInterestingPath：日志/缓存/Better BibTeX/tmp 不命中', () => {
  for (const rel of [
    'logs/x.log',
    'better-bibtex.sqlite',
    'better-bibtex-cache/x.json',
    'cache/y',
    'zotero.sqlite.tmp',
    'notes.tmp',
    'storage', // 目录本身不算
    '',
  ]) {
    assert.equal(isInterestingPath(rel), false, rel)
  }
})

test('createDebouncer：窗口内多次 trigger 只回调一次', () => {
  const clock = fakeTimers()
  const calls = []
  const debouncer = createDebouncer({
    delayMs: 5000,
    onFire: (count) => calls.push(count),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })
  debouncer.trigger()
  clock.advance(1000)
  debouncer.trigger()
  clock.advance(1000)
  debouncer.trigger()
  assert.equal(debouncer.pending(), true)

  // 静默期从最后一次 trigger 起算，未满不回调
  clock.advance(4999)
  assert.deepEqual(calls, [])
  clock.advance(1)
  assert.deepEqual(calls, [3], '一批窗口只回调一次，count 为该窗口触发次数')
  assert.equal(debouncer.pending(), false)
  assert.equal(clock.size(), 0)
})

test('createDebouncer：静默期满后回调，之后还能再触发', () => {
  const clock = fakeTimers()
  let fired = 0
  const debouncer = createDebouncer({
    delayMs: 200,
    onFire: () => { fired += 1 },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })
  assert.equal(debouncer.pending(), false)
  debouncer.trigger()
  assert.equal(debouncer.pending(), true)
  clock.advance(199)
  assert.equal(fired, 0)
  clock.advance(1)
  assert.equal(fired, 1)
  assert.equal(debouncer.pending(), false)

  debouncer.trigger()
  clock.advance(200)
  assert.equal(fired, 2)
})

test('createDebouncer：cancel 丢弃未触发回调且 pending() 归位', () => {
  const clock = fakeTimers()
  let fired = 0
  const debouncer = createDebouncer({
    delayMs: 100,
    onFire: () => { fired += 1 },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })
  debouncer.trigger()
  debouncer.trigger()
  assert.equal(debouncer.pending(), true)
  debouncer.cancel()
  assert.equal(debouncer.pending(), false)
  clock.advance(1000)
  assert.equal(fired, 0)
  assert.equal(clock.size(), 0)
})

test('watchZotero：目录不存在时记错误日志并返回全零空实现', () => {
  const root = mkdtempSync(join(tmpdir(), 'evo-watch-'))
  const errors = []
  try {
    const watcher = watchZotero({
      dataDir: join(root, 'not-there'),
      logger: { error: (msg) => errors.push(msg) },
    })
    assert.equal(typeof watcher.stop, 'function')
    assert.deepEqual(watcher.stats(), { triggers: 0, fired: 0, suppressed: 0, errors: 0 })
    assert.equal(errors.length, 1)
    // stop 幂等
    assert.doesNotThrow(() => {
      watcher.stop()
      watcher.stop()
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
