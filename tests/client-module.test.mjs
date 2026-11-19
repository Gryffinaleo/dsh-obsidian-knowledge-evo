import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import vm from 'node:vm'

const root = fileURLToPath(new URL('../', import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const clientPath = join(root, 'dist', 'client.js')

const FORBIDDEN = '@deepseek-ai/dsh-client-ui-primitives'
const NS = 'obsidian-knowledge-evo'

/** The browser half is a plain loader-format script; surface problems early. */
function readClient() {
  assert.ok(existsSync(clientPath), 'dist/client.js is missing — run `npm run build` first')
  return readFileSync(clientPath, 'utf8')
}

/** Minimal stand-in for the host React runtime (we never render in this test). */
const FakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (value) => ({ current: value }),
}

/**
 * Minimal Cordis-shaped context. Every `effect`/`inject`/`slots.inject`
 * callback runs eagerly so the test observes the registrations the real host
 * would eventually receive.
 */
function makeCtx(options = {}) {
  const calls = { tabs: [], slots: [], locales: [], resources: [], tabTypes: [] }
  const disposers = []
  const services = {}

  const effect = (fn) => {
    const disposer = typeof fn === 'function' ? fn() : undefined
    if (typeof disposer === 'function') disposers.push(disposer)
    return disposer
  }

  const ctx = {
    effect,
    slots: {
      inject(name, callback) {
        const disposer = callback()
        if (typeof disposer === 'function') disposers.push(disposer)
        return disposer
      },
      register(meta, component) {
        calls.slots.push({ name: meta && meta.name, meta, component })
        return () => {}
      },
    },
    locale: {
      register(namespace, dict) {
        calls.locales.push({ namespace, dict })
        return () => {}
      },
      bind: () => (key) => key,
      subscribe: () => () => {},
    },
    inject(deps, callback) {
      callback({
        get: (name) => services[name],
        effect,
      })
    },
    get(name) {
      return services[name]
    },
  }

  services.locale = ctx.locale
  services.slots = ctx.slots
  if (options.sidebar !== false) {
    services.betterSidebar = {
      registerTab(descriptor) {
        calls.tabs.push(descriptor)
        return () => {}
      },
    }
  }
  if (options.citationServices === true) {
    services.resources = {
      register(provider) {
        calls.resources.push(provider)
        return () => {}
      },
    }
    services.sidebarRightTabs = {
      register(descriptor) {
        calls.tabTypes.push(descriptor)
        return () => {}
      },
    }
    services.sidebarRight = {
      openResourceIn() { calls.opened = (calls.opened || 0) + 1 },
      openResource() {},
    }
  }
  return { ctx, calls, disposers }
}

/** Load dist/client.js the way the browser loader does, capturing the spec. */
function loadClientModule(source) {
  const captured = []
  globalThis.window = {
    __ModuleLoader__: {
      load(spec) {
        captured.push(spec)
      },
    },
  }
  try {
    vm.runInThisContext(source, { filename: clientPath })
  } finally {
    delete globalThis.window
  }
  assert.equal(captured.length, 1, 'exactly one __ModuleLoader__.load call')
  return captured[0]
}

test('package.json declares the browser half', () => {
  assert.ok(pkg.dsh && typeof pkg.dsh === 'object', 'package.json needs a dsh block')
  assert.ok(pkg.dsh.client && typeof pkg.dsh.client === 'object', 'package.json needs dsh.client')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.immediately, true)
  assert.deepEqual(pkg.dsh.client.inject, [
    '@deepseek-ai/dsh-client-ui-renderer',
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-settings',
  ])
  assert.equal(pkg.exports['./client'], './dist/client.js')
  // dist/**/*.js already publishes the browser bundle; assert it stays that way.
  assert.ok(pkg.files.includes('dist/**/*.js'), 'files must keep publishing dist/**/*.js')
})

test('client source ships in loader format and avoids the primitives package', () => {
  const source = readClient()
  assert.ok(source.includes('window.__ModuleLoader__.load'), 'missing loader shell')
  assert.ok(!source.includes(FORBIDDEN), 'the browser half must not require ' + FORBIDDEN)
  assert.ok(!/\bimport\s+[^(]/.test(source), 'loader-format scripts must not use import statements')
  assert.ok(!/\bexport\s+(?:default|const|function|class)\b/.test(source), 'loader-format scripts must not use export statements')
})

test('factory hands back { inject, apply } and registers both surfaces', () => {
  const spec = loadClientModule(readClient())
  assert.equal(spec.id, pkg.name, 'loader id must equal the package name')
  assert.equal(typeof spec.factory, 'function')

  const module = spec.factory((id) => {
    if (id === 'react') return FakeReact
    throw new Error('unexpected require: ' + id)
  })
  assert.equal(typeof module.apply, 'function')
  assert.ok(Array.isArray(module.inject))
  assert.ok(module.inject.includes('slots'))
  assert.ok(module.inject.includes('locale'))

  const { ctx, calls, disposers } = makeCtx()
  const cleanup = module.apply(ctx)

  // 1) right-sidebar tab registered through betterSidebar.registerTab
  assert.equal(calls.tabs.length, 1)
  const tab = calls.tabs[0]
  assert.equal(tab.id, NS + ':library')
  assert.equal(tab.order, 60)
  assert.equal(tab.single, true)
  assert.equal(typeof tab.title, 'function')
  assert.equal(typeof tab.description, 'function')
  assert.equal(typeof tab.component, 'function')

  // 2) plugin settings page registered on the plugin-config slot
  assert.deepEqual(
    calls.slots.map(item => item.name).sort(),
    ['plugins.bundle.config', 'sidebar.right.pane.tab', 'tool.call.toolview'],
  )
  const slot = calls.slots.find(item => item.name === 'plugins.bundle.config')
  assert.equal(slot.meta.key, pkg.name)
  assert.equal(slot.meta.locale, NS)
  assert.equal(typeof slot.component, 'function')

  // 3) dictionaries registered for both languages
  assert.equal(calls.locales.length, 1)
  assert.equal(calls.locales[0].namespace, NS)
  const dict = calls.locales[0].dict
  assert.ok(dict.zh && typeof dict.zh === 'object', 'zh dictionary missing')
  assert.ok(dict.en && typeof dict.en === 'object', 'en dictionary missing')
  assert.equal(typeof dict.zh['panel.title'], 'string')
  assert.equal(typeof dict.en['panel.title'], 'string')
  assert.equal(dict.zh['panel.title'], 'Obsidian 文献库')
  assert.equal(dict.en['panel.title'], 'Obsidian library')
  // 暂停只停自动同步：按钮与常驻提示必须说清楚，否则和"停止任务"混淆。
  assert.equal(dict.zh['action.pause'], '暂停自动同步')
  assert.equal(dict.zh['action.stop'], '停止当前任务')
  assert.equal(dict.zh['action.start'], '开始/继续任务')
  assert.equal(dict.zh['action.stopping'], '正在停止…')
  assert.match(dict.zh['pause.hint'], /不会中断正在跑的 OCR/)
  assert.equal(dict.en['action.pause'], 'Pause auto-sync')
  // 队列文案：全库/待处理/待 OCR/未索引/预计剩余
  for (const key of ['kpi.totalDocs', 'queue.title', 'queue.remaining', 'queue.pendingOcrValue', 'queue.notIndexedValue', 'queue.eta', 'progress.queueTodo', 'queue.mirrorNoPdf', 'action.start', 'action.stopping']) {
    assert.equal(typeof dict.zh[key], 'string', 'zh missing ' + key)
    assert.equal(typeof dict.en[key], 'string', 'en missing ' + key)
  }
  // MinerU 设置与确认气泡文案：中文/英文都要有，避免界面出现裸 key。
  for (const key of [
    'group.mineru', 'field.ocrProvider', 'field.mineruApiToken', 'mineru.groupHint',
    'mineru.token.set', 'mineru.token.unset', 'mineru.token.test', 'mineru.token.clear',
    'mineru.quota.title', 'mineru.quota.today', 'mineru.quota.remaining', 'mineru.quota.reset',
    'prompt.title', 'prompt.useLocal', 'prompt.stop', 'prompt.detail',
    'mineru.provider.auto', 'mineru.model.vlm', 'mineru.scope.ocr-pages',
  ]) {
    assert.equal(typeof dict.zh[key], 'string', 'zh missing ' + key)
    assert.equal(typeof dict.en[key], 'string', 'en missing ' + key)
  }
  assert.equal(dict.zh['prompt.useLocal'], '是，用本地 Ollama 继续')
  assert.equal(dict.zh['prompt.stop'], '否，停止任务并暂停同步')

  // 4) the returned cleanup is callable (twice, without throwing)
  assert.equal(typeof cleanup, 'function')
  assert.doesNotThrow(() => cleanup())
  assert.doesNotThrow(() => cleanup())
  assert.ok(disposers.length > 0, 'registrations must be disposed through ctx.effect')

  // 5) 首次渲染（snap 仍为 null）不能抛：betterSidebar 会整块报错。
  //    回归用例覆盖 "Cannot read properties of null (reading 'busy')"。
  const panel = calls.tabs[0].component
  assert.equal(typeof panel, 'function')
  assert.doesNotThrow(() => { panel({ visible: true, t: (key) => key }) }, 'panel render with snap=null must not throw')
})

test('apply survives a host without betterSidebar', () => {
  const spec = loadClientModule(readClient())
  const module = spec.factory(() => FakeReact)
  const { ctx, calls } = makeCtx({ sidebar: false })
  assert.doesNotThrow(() => module.apply(ctx))
  assert.equal(calls.tabs.length, 0)
  assert.deepEqual(
    calls.slots.map(item => item.name).sort(),
    ['plugins.bundle.config', 'sidebar.right.pane.tab', 'tool.call.toolview'],
    'settings/citation slots do not depend on better-sidebar',
  )
})

test('fmtEta(null)=— 且趋势/动作摘要纯函数行为正确', () => {
  const spec = loadClientModule(readClient())
  const module = spec.factory(() => FakeReact)
  assert.ok(module.__test && typeof module.__test === 'object', 'factory should expose __test helpers')
  const t = (key) => key
  const { fmtEta, fmtRate, trendSummary, actionSummaryText } = module.__test

  // 用户实际看到的"预计剩余 1 分钟"根因：Number(null) === 0。
  assert.equal(fmtEta(null, t), '—')
  assert.equal(fmtEta(undefined, t), '—')
  assert.equal(fmtEta(0, t), '—')
  assert.equal(fmtEta(1.5, t), '1.5 unit.hour')
  assert.equal(fmtEta(0.5, t), '30 unit.min')
  assert.equal(fmtRate(null, t), '—')
  assert.equal(fmtRate(0, t), '—')

  // 趋势：OCR 页数全段不变 → flat（不画平线）；有变化时给两端 min/max。
  const flat = trendSummary([{ ocrPages: 3 }, { ocrPages: 3 }, { ocrPages: 3 }], 'ocrPages')
  assert.equal(flat.flat, true)
  assert.equal(flat.min, 3)
  assert.equal(flat.max, 3)
  const rising = trendSummary([{ ocrPages: 3 }, { ocrPages: 5 }, { ocrPages: 8 }], 'ocrPages')
  assert.equal(rising.flat, false)
  assert.deepEqual(rising.values, [3, 5, 8])
  assert.equal(rising.min, 3)
  assert.equal(rising.max, 8)
  assert.equal(trendSummary([], 'ocrPages').flat, false)

  // 动作结果摘要：sync 看镜像/跳过/失败，index 看处理/分块；取不到的项不显示。
  const dict = {
    'result.mirror': '镜像 {n} 篇',
    'result.skip': '跳过 {n}',
    'result.fail': '失败 {n}',
    'result.processed': '处理 {n} 篇',
    'result.chunks': '分块 {n}',
    'result.failed': '失败'
  }
  const tt = (key) => dict[key] || key
  assert.equal(
    actionSummaryText({ action: 'sync' }, { ok: true, summary: { mirrored: 12, skipped: 3, failed: 0 } }, tt),
    '镜像 12 篇 / 跳过 3 / 失败 0'
  )
  assert.equal(
    actionSummaryText({ action: 'index' }, { ok: true, summary: { processed: 5, chunks: 40 } }, tt),
    '处理 5 篇 / 分块 40'
  )
  assert.equal(actionSummaryText({ action: 'sync' }, { ok: false, error: 'boom' }, tt), 'boom')
  assert.equal(actionSummaryText({ action: 'sync' }, null, tt), '')
})

test('client 文案与趋势指标：OCR 页数趋势 / 未运行提示 / Zotero 诊断行', () => {
  const source = readClient()
  assert.ok(source.includes("pick: 'ocrPages'"), 'trend must plot trend[].ocrPages')
  assert.ok(!source.includes("chunkSum > 0 ? 'chunks' : 'docs'"), 'old chunks/docs pick must be gone')

  const spec = loadClientModule(source)
  const module = spec.factory(() => FakeReact)
  const { ctx, calls } = makeCtx()
  module.apply(ctx)
  const zh = calls.locales[0].dict.zh
  const en = calls.locales[0].dict.en

  assert.equal(zh['trend.title'], 'OCR 已完成页数趋势')
  assert.match(zh['trend.legend'], /每 60 秒一个采样点/)
  assert.match(zh['trend.flat'], /没有变化/)
  assert.match(zh['trend.empty'], /采样点不足/)
  assert.match(zh['ocr.notRunning'], /OCR 未在运行/)
  assert.match(zh['zoteroDiag.ok'], /total=\{total\}/)
  assert.match(zh['zoteroDiag.missing'], /未就绪/)
  assert.equal(typeof en['trend.title'], 'string')
  assert.equal(typeof en['ocr.notRunning'], 'string')
})

test('文献引用 UI：右侧栏资源类型 + 聊天工具卡片 + 引用地址纯函数', () => {
  const spec = loadClientModule(readClient())
  const module = spec.factory((id) => {
    if (id === 'react') return FakeReact
    throw new Error('unexpected require: ' + id)
  })
  const { ctx, calls } = makeCtx({ citationServices: true })
  const cleanup = module.apply(ctx)

  // 1) 资源 provider：obsidian-citation 协议
  assert.equal(calls.resources.length, 1)
  const provider = calls.resources[0]
  assert.equal(provider.protocol, 'obsidian-citation')
  assert.equal(typeof provider.open, 'function')

  // 2) 右侧栏标签类型：地址模式 + 可打开判断 + 标题
  assert.equal(calls.tabTypes.length, 1)
  const tabType = calls.tabTypes[0]
  assert.match(tabType.id, /citation/)
  assert.equal(tabType.kind, 'obsidian-citation')
  assert.deepEqual(tabType.patterns, ['dsh-resource://obsidian-citation/**'])
  assert.equal(tabType.priority, 'builtin')
  assert.equal(typeof tabType.canOpen, 'function')
  assert.equal(typeof tabType.title, 'function')

  // 3) 标签体挂到 pane.tab，聊天卡片挂到 tool.call.toolview（key=lit_search）
  const paneSlot = calls.slots.find(item => item.name === 'sidebar.right.pane.tab')
  assert.ok(paneSlot, '应注册右侧栏标签体')
  assert.equal(typeof paneSlot.component, 'function')
  const toolSlot = calls.slots.find(item => item.name === 'tool.call.toolview')
  assert.ok(toolSlot, '应注册 lit_search 工具卡片')
  assert.equal(toolSlot.meta.key, 'lit_search')
  assert.equal(typeof toolSlot.component, 'function')

  // 4) 地址纯函数：生成 / 解析 / 短标题
  const helpers = module.__test
  const address = helpers.citationAddress('abc12345', 2)
  assert.equal(address, 'dsh-resource://obsidian-citation/search/abc12345/2')
  assert.deepEqual(helpers.parseCitationAddress(address), { searchId: 'abc12345', index: 2 })
  assert.deepEqual(helpers.parseCitationAddress('dsh-resource://obsidian-citation/search/abc12345'), { searchId: 'abc12345', index: null })
  assert.equal(helpers.parseCitationAddress('dsh-resource://other/x'), null)
  assert.equal(helpers.parseCitationAddress('nonsense'), null)
  assert.equal(helpers.citationAddress('', 0), '')
  assert.equal(helpers.citationShortTitle('02Literature/808/Clutter/马 - 2022 - 海杂波.md'), '马 - 2022 - 海杂波')

  // 5) 文案齐全（中英各一份，避免界面出现裸 key）
  const zh = calls.locales[0].dict.zh
  const en = calls.locales[0].dict.en
  for (const key of ['cite.tab', 'cite.tool.title', 'cite.tool.summary', 'cite.tool.openAll', 'cite.expired', 'cite.copyPath', 'bib.line', 'bib.none', 'bib.noCitekey', 'field.syncBib']) {
    assert.equal(typeof zh[key], 'string', 'zh missing ' + key)
    assert.equal(typeof en[key], 'string', 'en missing ' + key)
  }

  assert.doesNotThrow(() => cleanup())
})
