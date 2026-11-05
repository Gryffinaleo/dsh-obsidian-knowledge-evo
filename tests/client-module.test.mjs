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
  const calls = { tabs: [], slots: [], locales: [] }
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
  assert.equal(calls.slots.length, 1)
  const slot = calls.slots[0]
  assert.equal(slot.name, 'plugins.bundle.config')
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
  assert.equal(dict.zh['panel.title'], '文献库')

  // 4) the returned cleanup is callable (twice, without throwing)
  assert.equal(typeof cleanup, 'function')
  assert.doesNotThrow(() => cleanup())
  assert.doesNotThrow(() => cleanup())
  assert.ok(disposers.length > 0, 'registrations must be disposed through ctx.effect')
})

test('apply survives a host without betterSidebar', () => {
  const spec = loadClientModule(readClient())
  const module = spec.factory(() => FakeReact)
  const { ctx, calls } = makeCtx({ sidebar: false })
  assert.doesNotThrow(() => module.apply(ctx))
  assert.equal(calls.tabs.length, 0)
  assert.equal(calls.slots.length, 1, 'the settings page does not depend on better-sidebar')
})
