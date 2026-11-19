import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createLibraryController,
  describeBibSummary,
  litSearchMeta,
  litSearchText,
  litSearchValue,
  makeLitSearchTool,
  registerLibrary,
} from '../dist/library/controller.js'
import { ROUTE_CITE, registerUiRoutes } from '../dist/library/ui.js'

function tempDir(tag) {
  return mkdtempSync(join(tmpdir(), 'litcit-' + tag + '-'))
}

const HIT = {
  rank: 1,
  score: 0.91,
  docId: 'AAAA1111',
  notePath: '02Literature/808/Clutter/马 - 2022 - 海杂波.md',
  page: 82,
  heading: '第三章 海浪谱',
  title: '基于深度学习与海洋环境参数的海杂波特性研究',
  citekey: 'ma2022',
  citation: '[[02Literature/808/Clutter/马 - 2022 - 海杂波]] · p.82 · [@ma2022]',
  text: '正文'.repeat(300),
}

test('lit_search 结构化值：文本与旧版逐字一致，meta 摘录截断', async () => {
  const retained = []
  const controller = {
    async runSearch() {
      return { ok: true, query: '海杂波', took: 1.2, count: 100, model: 'bge-m3:latest', dim: 1024, hits: [HIT] }
    },
    retainSearch(result) {
      retained.push(result)
      return 'abc12345'
    },
  }
  const tool = makeLitSearchTool(controller)
  const value = await tool.execute({ query: '海杂波', top: 8 })
  assert.equal(value.searchId, 'abc12345')
  assert.equal(value.error, '')
  assert.equal(value.count, 100)
  assert.equal(value.hits.length, 1)
  assert.equal(value.hits[0].text.length, 320)
  assert.equal(retained.length, 1)

  const rendered = tool.output.render({}, value)
  assert.equal(rendered.length, 1)
  assert.equal(rendered[0].type, 'text')
  assert.equal(
    rendered[0].text,
    '命中 1 条（索引 100 块，耗时 1.2s）：\n\n'
      + '1. ' + HIT.citation + '\n   章节：' + HIT.heading + '\n   ' + HIT.text.slice(0, 320),
  )

  const meta = tool.output.presentationMeta({}, value)
  assert.equal(meta.searchId, 'abc12345')
  assert.equal(meta.query, '海杂波')
  assert.equal(meta.count, 100)
  assert.equal(meta.hits[0].citekey, 'ma2022')
  assert.equal(meta.hits[0].page, 82)
  assert.equal(meta.hits[0].snippet.length, 240)
  assert.equal(meta.hits[0].text, undefined, 'meta 不携带完整正文')
})

test('lit_search 失败/空命中：render 文案与旧版一致，且不会去 retain', async () => {
  let retainedCount = 0
  const failing = makeLitSearchTool({
    async runSearch() {
      throw new Error('python 挂了')
    },
    retainSearch() {
      retainedCount += 1
      return 'x'
    },
  })
  const failedValue = await failing.execute({ query: 'x' })
  assert.match(failedValue.error, /python 挂了/)
  assert.equal(failedValue.searchId, '')
  assert.equal(failing.output.render({}, failedValue)[0].text, '检索失败：python 挂了')
  assert.equal(retainedCount, 0)

  const emptyValue = litSearchValue({ ok: true, query: 'x', took: 0.3, count: 59498, hits: [] }, '')
  assert.equal(litSearchText(emptyValue), '没有命中。索引 59498 块，可换关键词再试。')
  assert.deepEqual(litSearchMeta(emptyValue).hits, [])
})

test('describeBibSummary：状态/失败/关闭/无变化都有话说', () => {
  assert.equal(describeBibSummary(null), '')
  assert.match(describeBibSummary({ ok: true, entries: 417, missingCites: 2 }), /417 条.*2 条 citekey 未匹配/)
  assert.match(describeBibSummary({ ok: true, entries: 417, missingCites: 0, notesWithoutCitekey: 300 }), /300 篇笔记无 citekey/)
  assert.match(describeBibSummary({ ok: true, entries: 417, skipped: 'unchanged' }), /无变化（417 条）/)
  assert.match(describeBibSummary({ ok: false, error: 'translator 挂了' }), /失败：translator 挂了/)
  assert.match(describeBibSummary({ disabled: true }), /已关闭/)
  assert.match(describeBibSummary({ skipped: 'dry-run' }), /dry-run/)
})

/** 假 CLI 服务：只为让 registerLibrary/registerUiRoutes 能装配。 */
function makeCtx(connection) {
  const registered = []
  return {
    registered,
    ctx: {
      get: name => (name === 'connection' ? connection : null),
      tools: { register(definition) { registered.push(definition); return () => {} } },
      logger: { error: () => {}, warn: () => {} },
      inject(_deps, callback) {
        callback({
          get: name => (name === 'connection' ? connection : null),
          effect: fn => {
            const dispose = fn()
            return typeof dispose === 'function' ? dispose : () => {}
          },
        })
        return () => {}
      },
    },
  }
}

test('lit_search 注册进 tools：结构化 output + presentationMeta', async () => {
  const vault = tempDir('register')
  try {
    const { ctx, registered } = makeCtx(null)
    const controller = createLibraryController({
      ctx,
      vaultPath: vault,
      libraryDir: join(vault, '.dsh', 'runtime', 'library'),
      settings: {
        zoteroDataDir: '', embedModel: 'bge-m3:latest', ocrModel: 'deepseek-ocr:latest',
        ollamaBaseUrl: 'http://127.0.0.1:1', mineruDecisionTimeoutMs: 0,
      },
    })
    registerLibrary(controller, ctx)
    const tool = registered.find(item => item.name === 'lit_search')
    assert.ok(tool, '应注册 lit_search')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(typeof tool.output.presentationMeta, 'function')
    assert.equal(tool.output.schema.type, 'object')
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})

test('recentSearches LRU：只保留最近 20 次，旧 id 查不到', () => {
  const vault = tempDir('lru')
  try {
    const { ctx } = makeCtx(null)
    const controller = createLibraryController({
      ctx,
      vaultPath: vault,
      libraryDir: join(vault, '.dsh', 'runtime', 'library'),
      settings: { zoteroDataDir: '', ollamaBaseUrl: 'http://127.0.0.1:1' },
    })
    const ids = []
    for (let i = 0; i < 25; i += 1) {
      ids.push(controller.retainSearch({ query: 'q' + i, took: 1, count: 3, hits: [HIT] }))
    }
    assert.equal(controller.retainedSearch(ids[24]).query, 'q24')
    assert.equal(controller.retainedSearch(ids[4]), null, '最旧的 5 条应被淘汰')
    assert.equal(controller.retainedSearch('nope'), null)
    assert.equal(controller.retainedSearch(''), null)
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})

test('cite 路由：按 searchId 回查命中；未知 id 返回 expired', async () => {
  const vault = tempDir('route')
  try {
    const routes = []
    const connection = {
      fetch: {
        register(definition) {
          routes.push(definition)
          return () => {}
        },
      },
    }
    const { ctx } = makeCtx(connection)
    const controller = createLibraryController({
      ctx,
      vaultPath: vault,
      libraryDir: join(vault, '.dsh', 'runtime', 'library'),
      settings: { zoteroDataDir: '', ollamaBaseUrl: 'http://127.0.0.1:1' },
    })
    const searchId = controller.retainSearch({ query: '海杂波', took: 2.1, count: 100, hits: [HIT] })
    registerUiRoutes(controller, ctx)
    const route = routes.find(item => item.path === ROUTE_CITE)
    assert.ok(route, '应注册 cite 路由')
    const hitOf = async (body) => (await route.fetch({ json: async () => body })).json()

    const ok = await hitOf({ searchId, index: 0 })
    assert.equal(ok.ok, true)
    assert.equal(ok.value.searchId, searchId)
    assert.equal(ok.value.query, '海杂波')
    assert.equal(ok.value.selectedIndex, 0)
    assert.equal(ok.value.items.length, 1)
    assert.equal(ok.value.items[0].citekey, 'ma2022')
    assert.equal(ok.value.items[0].snippet.length, 400)
    assert.equal(ok.value.items[0].text.length, Math.min(HIT.text.length, 800))

    const noIndex = await hitOf({ searchId })
    assert.equal(noIndex.value.selectedIndex, null)

    const expired = await hitOf({ searchId: 'deadbeef' })
    assert.equal(expired.ok, false)
    assert.equal(expired.error.code, 'expired')
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})
