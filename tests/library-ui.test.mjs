import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LIBRARY_DEFAULTS,
  readSettingsOverride,
  resolveLibrarySettings,
  writeSettingsOverride,
} from '../dist/library/settings.js'
import {
  ROUTE_ACT,
  ROUTE_MODELS,
  ROUTE_SETTINGS,
  ROUTE_STATE,
  ROUTE_VAULT_CHECK,
  ROUTE_VAULT_SET,
  ROUTE_CITE,
  buildSnapshot,
  readMetrics,
  registerUiRoutes,
  sampleMetrics,
} from '../dist/library/ui.js'

function tempDir(tag) {
  return mkdtempSync(join(tmpdir(), 'oke-ui-' + tag + '-'))
}

/** 临时库：docs.jsonl + 一个活动索引 + ocr-cache + 两个趋势采样点。 */
function seedLibrary() {
  const vault = tempDir('vault')
  const libraryDir = join(vault, '.dsh', 'runtime', 'library')
  const baseDir = join(vault, '04Embedded-vector')
  const indexDir = join(baseDir, 'bge-m3-latest-1024')
  mkdirSync(libraryDir, { recursive: true })
  mkdirSync(indexDir, { recursive: true })
  writeFileSync(join(baseDir, 'docs.jsonl'), [
    JSON.stringify({ docId: 'AAAA', fingerprint: 'f1', pages: 100, needsOcr: 10 }),
    JSON.stringify({ docId: 'BBBB', fingerprint: 'f2', pages: 50, needsOcr: 5 }),
  ].join('\n') + '\n', 'utf8')
  writeFileSync(join(indexDir, 'meta.json'), JSON.stringify({
    model: 'bge-m3:latest', dim: 1024, count: 42, updatedAt: '2025-11-05T01:54:00.000Z',
  }), 'utf8')
  writeFileSync(join(indexDir, 'vectors.f32'), Buffer.alloc(3 * 1048576))
  mkdirSync(join(libraryDir, 'ocr-cache'), { recursive: true })
  // 正常页缓存要够长；空文件是旧版本失败时留下的残渣，不能被算成"已完成"。
  for (const name of ['a.md', 'b.md', 'c.md']) writeFileSync(join(libraryDir, 'ocr-cache', name), 'page text with real content', 'utf8')
  writeFileSync(join(libraryDir, 'ocr-cache', 'empty.md'), '', 'utf8')
  const now = Date.now()
  writeFileSync(join(libraryDir, 'metrics.jsonl'), [
    JSON.stringify({ t: now - 720000, docs: 1, chunks: 10, ocrPages: 0, pendingPages: 20 }),
    JSON.stringify({ t: now - 660000, docs: 1, chunks: 10, ocrPages: 1, pendingPages: 18 }),
    JSON.stringify({ t: now - 600000, docs: 2, chunks: 30, ocrPages: 2, pendingPages: 15 }),
  ].join('\n') + '\n', 'utf8')
  return { vault, libraryDir, baseDir, now }
}

function controllerFor(fixture) {
  const { vault, libraryDir, baseDir } = fixture
  const state = {
    paused: false,
    pausedAt: null,
    pendingEvents: 0,
    lastEventAt: '2025-11-05T02:11:00.000Z',
    lastRunAt: '2025-11-05T02:10:00.000Z',
  }
  return {
    vaultPath: vault,
    libraryDir,
    baseDir,
    busy: null,
    state: () => ({ ...state }),
    // 真实 controller 的 settings 是动态读盘；假控制器用 getter 模拟，验证"保存后立即生效"。
    get settings() {
      return resolveLibrarySettings(
        { ollamaBaseUrl: 'http://127.0.0.1:1' },
        { vaultPath: vault, zoteroDataDir: join(vault, 'Zotero') },
      )
    },
    pause() {
      return { ...state, paused: true }
    },
    resume() {
      return { ...state, paused: false }
    },
    runSync: () => Promise.resolve({ ok: true, mirrored: 1 }),
    runIndex: () => Promise.resolve({ ok: true }),
    isPaused: () => false,
  }
}

test('settings-ui 覆盖：往返一致、只存改过的键、坏 JSON 忽略', () => {
  const dir = tempDir('settings')
  try {
    assert.deepEqual(readSettingsOverride(dir), {})
    const first = writeSettingsOverride(dir, {
      ocrDpi: 220,
      embedModel: 'bge-m4:latest',
      不存在的键: 1,
      ignored: 'x',
    })
    assert.deepEqual(first, { ocrDpi: 220, embedModel: 'bge-m4:latest' })
    assert.deepEqual(readSettingsOverride(dir), first)
    // 第二个补丁与已有键合并，不整体覆盖
    writeSettingsOverride(dir, { ocrEnabled: false })
    assert.deepEqual(readSettingsOverride(dir), { ocrDpi: 220, embedModel: 'bge-m4:latest', ocrEnabled: false })
    // 原子写：没有遗留临时文件
    assert.equal(existsSync(join(dir, 'settings-ui.json.tmp')), false)
    // 坏 JSON / 非对象：返回 {}，不抛
    writeFileSync(join(dir, 'settings-ui.json'), '{{{', 'utf8')
    assert.doesNotThrow(() => readSettingsOverride(dir))
    assert.deepEqual(readSettingsOverride(dir), {})
    writeFileSync(join(dir, 'settings-ui.json'), '[1,2]', 'utf8')
    assert.deepEqual(readSettingsOverride(dir), {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('设置解析优先级：显式 config > settings-ui > 环境变量 > 默认值；非法覆盖值退回下一层', () => {
  const vault = tempDir('vault')
  const zotero = join(vault, 'zotero-data')
  const libraryDir = join(vault, '.dsh', 'runtime', 'library')
  try {
    const env = { vaultPath: vault, zoteroDataDir: zotero }
    writeSettingsOverride(libraryDir, { ocrDpi: 200, ocrModel: 'ui-ocr:latest', chunkChars: 1200 })

    // 第 1 层：显式 config 压过界面覆盖；config 没给的键才用界面值
    const explicit = resolveLibrarySettings({ ocrDpi: 260, ocrModel: 'config-ocr:latest' }, env)
    assert.equal(explicit.ocrDpi, 260)
    assert.equal(explicit.ocrModel, 'config-ocr:latest')
    assert.equal(explicit.chunkChars, 1200)
    assert.equal(explicit.vaultPath, vault)
    assert.equal(explicit.zoteroDataDir, zotero)

    // 第 2 层：没有 config 时界面覆盖压过默认值
    const fromUi = resolveLibrarySettings({}, env)
    assert.equal(fromUi.ocrDpi, 200)
    assert.equal(fromUi.ocrModel, 'ui-ocr:latest')
    assert.equal(fromUi.embedModel, LIBRARY_DEFAULTS.embedModel)

    // 第 3 层：文件里的非法值走范围收敛/类型校验，退回默认值而不是抛
    writeFileSync(join(libraryDir, 'settings-ui.json'), JSON.stringify({
      ocrDpi: 9999, ocrEnabled: 'yes', chunkChars: 'abc', debounceMs: -1, embedBatch: 0,
    }), 'utf8')
    const invalid = resolveLibrarySettings({}, env)
    assert.equal(invalid.ocrDpi, LIBRARY_DEFAULTS.ocrDpi)
    assert.equal(invalid.ocrEnabled, LIBRARY_DEFAULTS.ocrEnabled)
    assert.equal(invalid.chunkChars, LIBRARY_DEFAULTS.chunkChars)
    assert.equal(invalid.debounceMs, LIBRARY_DEFAULTS.debounceMs)
    assert.equal(invalid.embedBatch, LIBRARY_DEFAULTS.embedBatch)

    // 坏 JSON：同样静默忽略
    writeFileSync(join(libraryDir, 'settings-ui.json'), '{{{', 'utf8')
    assert.equal(resolveLibrarySettings({}, env).ocrDpi, LIBRARY_DEFAULTS.ocrDpi)

    // 环境变量层：没有 config/覆盖时 DSH_KNOWLEDGE_VAULT 生效
    const previous = process.env.DSH_KNOWLEDGE_VAULT
    try {
      process.env.DSH_KNOWLEDGE_VAULT = join(vault, 'env-vault')
      const fromEnv = resolveLibrarySettings({ zoteroDataDir: zotero }, {})
      assert.equal(fromEnv.vaultPath, join(vault, 'env-vault'))
      assert.equal(fromEnv.vaultPathSource, 'env')
      assert.equal(fromEnv.zoteroDataDir, zotero)
    } finally {
      if (previous === undefined) delete process.env.DSH_KNOWLEDGE_VAULT
      else process.env.DSH_KNOWLEDGE_VAULT = previous
    }
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})

test('Snapshot 组装：index / ocr / state / trend / settings 按契约字段与数值', async () => {
  const fixture = seedLibrary()
  try {
    const controller = controllerFor(fixture)
    const snapshot = await buildSnapshot(controller)

    assert.match(snapshot.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    assert.equal(snapshot.vault, fixture.vault)
    assert.equal(snapshot.zotero, join(fixture.vault, 'Zotero'))
    assert.equal(snapshot.baseDir, fixture.baseDir)
    assert.equal(snapshot.busy, null)
    assert.deepEqual(snapshot.state, {
      paused: false,
      pausedAt: null,
      pendingEvents: 0,
      lastEventAt: '2025-11-05T02:11:00.000Z',
      lastSyncAt: '2025-11-05T02:10:00.000Z',
      interrupted: null,
    })
    // 队列口径：假控制器没有 indexDocs()，退化为"已索引 = 全库"，镜像记录为 0。
    assert.deepEqual({
      totalDocs: snapshot.queue.totalDocs,
      indexedDocs: snapshot.queue.indexedDocs,
      pendingOcrDocs: snapshot.queue.pendingOcrDocs,
      pendingOcrPages: snapshot.queue.pendingOcrPages,
      remainingDocs: snapshot.queue.remainingDocs,
      mirrorDocs: snapshot.queue.mirrorDocs,
    }, {
      totalDocs: 2,
      indexedDocs: 2,
      pendingOcrDocs: 2,
      pendingOcrPages: 15,
      remainingDocs: 2,
      mirrorDocs: 0,
    })
    assert.ok(snapshot.queue.etaHours > 0)
    assert.deepEqual(snapshot.index, {
      name: 'bge-m3-latest-1024',
      count: 42,
      docs: 2,
      pages: 150,
      mb: 3,
      dim: 1024,
      model: 'bge-m3:latest',
      updatedAt: '2025-11-05T01:54:00.000Z',
    })
    // pendingPages = 10+5；donePages = ocr-cache 下 3 个有效 .md（空文件不算）；
    // 正增量 3 个（0→1、1→2 各 60 秒；2→3 是本次调用追加的采样）→ 中位数 60 秒/页；
    // etaHours = 15*60/3600 = 0.25 → 0.3
    assert.deepEqual({
      pendingPages: snapshot.ocr.pendingPages,
      donePages: snapshot.ocr.donePages,
      pendingDocs: snapshot.ocr.pendingDocs,
      failedPages: snapshot.ocr.failedPages,
      givenUpPages: snapshot.ocr.givenUpPages,
      secPerPage: snapshot.ocr.secPerPage,
      rateSource: snapshot.ocr.rateSource,
      etaHours: snapshot.ocr.etaHours,
      running: snapshot.ocr.running,
    }, {
      pendingPages: 15,
      donePages: 3,
      pendingDocs: 2,
      failedPages: 0,
      givenUpPages: 0,
      secPerPage: 60,
      etaHours: 0.3,
      rateSource: 'measured',
      running: true,
    })
    // 还没有 progress.json → progress 为 null
    assert.equal(snapshot.progress, null)
    assert.match(snapshot.ocr.lastAdvanceAt, /^\d{4}-\d{2}-\d{2}T/)
    assert.ok(snapshot.ocr.advancePerHour > 0)
    // Zotero 服务不可达（假控制器没给 ctx）→ 诊断块存在且标 missing
    assert.equal(snapshot.zoteroDiag.service, 'missing')
    // 最近两条采样距今 >60 秒，所以 state 调用会追加一条
    assert.equal(snapshot.trend.length, 4)
    const latest = snapshot.trend[snapshot.trend.length - 1]
    assert.equal(latest.docs, 2)
    assert.equal(latest.chunks, 42)
    assert.equal(latest.ocrPages, 3)
    assert.equal(latest.pendingPages, 15)
    assert.ok(Math.abs(latest.t - Date.now()) < 5000)
    // settings 严格是契约字段；MinerU Token 明文不在其中，只暴露"已配置/到期/指纹"。
    assert.deepEqual(Object.keys(snapshot.settings).sort(), [
      'autoSyncOnStart', 'chunkChars', 'debounceMs', 'embedBatch', 'embedModel',
      'figureCaptions', 'figurePageFallback', 'layoutModelPath', 'mineruApiTokenSet', 'mineruBaseUrl', 'mineruDailyPageLimit',
      'mineruDecisionTimeoutMs', 'mineruLanguage', 'mineruMaxPagesPerRequest',
      'mineruModel', 'mineruPollIntervalMs', 'mineruRequestTimeoutMs', 'mineruScope',
      'mineruTokenExpiresAt', 'mineruTokenExpiresEstimated', 'mineruTokenFingerprint',
      'mineruTokenSetAt',
      'ocrDpi', 'ocrEnabled', 'ocrModel', 'ocrProvider', 'ocrStallTimeoutMs',
      'ocrTimeoutMs', 'ollamaBaseUrl', 'pythonExe', 'syncBib', 'vaultPath', 'vaultPathSource', 'zoteroDataDir',
    ])
    assert.equal(snapshot.settings.mineruApiTokenSet, false)
    // 引用库（BibTeX）状态：没跑过同步时为 null，跑过后是 syncBibtex 的摘要。
    assert.equal(Object.prototype.hasOwnProperty.call(snapshot, 'bib'), true)
    assert.equal(snapshot.bib, null)
    assert.equal(snapshot.settings.ocrProvider, 'auto')
    assert.equal(snapshot.settings.ocrDpi, LIBRARY_DEFAULTS.ocrDpi)
    assert.equal(snapshot.settings.embedModel, 'bge-m3:latest')
    // Ollama 不可用 → 空数组而不是报错
    assert.deepEqual(snapshot.models, { vision: [], embedding: [] })

    // 60 秒内再次 state：趋势不重复追加；busy='index' 时 running 为真
    controller.busy = 'index'
    const second = await buildSnapshot(controller)
    assert.equal(second.trend.length, 4)
    assert.equal(second.ocr.running, true)
  } finally {
    rmSync(fixture.vault, { recursive: true, force: true })
  }
})

test('Snapshot：没有索引时 index 退化为 0 / null', async () => {
  const vault = tempDir('empty')
  const libraryDir = join(vault, '.dsh', 'runtime', 'library')
  const baseDir = join(vault, '04Embedded-vector')
  try {
    mkdirSync(libraryDir, { recursive: true })
    mkdirSync(baseDir, { recursive: true })
    const controller = {
      vaultPath: vault,
      libraryDir,
      baseDir,
      busy: null,
      state: () => ({ paused: false }),
      settings: resolveLibrarySettings({ ollamaBaseUrl: 'http://127.0.0.1:1' }, { vaultPath: vault, zoteroDataDir: '' }),
    }
    const snapshot = await buildSnapshot(controller)
    assert.deepEqual(snapshot.index, {
      name: null, count: 0, docs: 0, pages: 0, mb: 0, dim: 0, model: null, updatedAt: null,
    })
    assert.deepEqual(snapshot.ocr, {
      pendingPages: 0, donePages: 0, pendingDocs: 0, failedPages: 0, givenUpPages: 0,
      secPerPage: null, etaHours: null, rateSource: null,
      running: false, lastAdvanceAt: null, advancePerHour: null,
    })
    // 空库也会写入第一条趋势采样
    assert.equal(snapshot.trend.length, 1)
    assert.deepEqual(snapshot.trend[0].docs, 0)
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})

test('Snapshot.queue：同步到一半（state.docs 只有 1 篇）也必须报全库 371，而不是 1', async () => {
  const vault = tempDir('partial-mirror')
  const libraryDir = join(vault, '.dsh', 'runtime', 'library')
  const baseDir = join(vault, '04Embedded-vector')
  try {
    mkdirSync(libraryDir, { recursive: true })
    mkdirSync(baseDir, { recursive: true })
    const docs = Array.from({ length: 371 }, (_, index) => ({ docId: 'D' + String(index).padStart(7, '0'), pdfPath: 'p', pdfStem: 's' }))
    const controller = {
      vaultPath: vault,
      libraryDir,
      baseDir,
      busy: 'sync',
      // indexDocs 是"全库发现"；镜像进行中 state.docs 只有 1 条，不能拿它当全库。
      indexDocs: () => docs,
      state: () => ({
        paused: false,
        docs: { D0000000: { itemKey: 'K1', mainPdf: 'p', title: 'T', hasPdf: true } },
        // 上一次同步实际扫到 341 条 Zotero 条目（storage 里另有 30 个未被条目引用的 PDF）。
        lastRunResult: { total: 341 },
      }),
      settings: resolveLibrarySettings({ ollamaBaseUrl: 'http://127.0.0.1:1' }, { vaultPath: vault, zoteroDataDir: '' }),
    }
    const snapshot = await buildSnapshot(controller)
    assert.equal(snapshot.queue.totalDocs, 371)
    assert.equal(snapshot.queue.mirrorDocs, 1)
    // 镜像分母用条目数，不用 storage 的 371，否则进度永远差 30 篇。
    assert.equal(snapshot.queue.mirrorTotal, 341)
    assert.equal(snapshot.queue.mirrorMissing, 340)
    assert.equal(snapshot.queue.notIndexedDocs, 371)
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})

test('Snapshot.queue：没有 PDF 的条目不算待镜像，警告不会永远消不掉', async () => {
  const vault = tempDir('no-pdf-mirror')
  const libraryDir = join(vault, '.dsh', 'runtime', 'library')
  const baseDir = join(vault, '04Embedded-vector')
  try {
    mkdirSync(libraryDir, { recursive: true })
    mkdirSync(baseDir, { recursive: true })
    const docs = Array.from({ length: 371 }, (_, index) => ({ docId: 'D' + String(index).padStart(7, '0'), pdfPath: 'p', pdfStem: 's' }))
    const mirrored = {}
    for (let index = 0; index < 340; index += 1) {
      mirrored['D' + String(index).padStart(7, '0')] = { itemKey: 'K' + index, mainPdf: 'p', hasPdf: true, title: 'T' }
    }
    const controller = {
      vaultPath: vault,
      libraryDir,
      baseDir,
      busy: null,
      indexDocs: () => docs,
      state: () => ({
        paused: false,
        docs: mirrored,
        lastRunResult: { total: 341, skippedNoPdf: 1 },
      }),
      settings: resolveLibrarySettings({ ollamaBaseUrl: 'http://127.0.0.1:1' }, { vaultPath: vault, zoteroDataDir: '' }),
    }
    const snapshot = await buildSnapshot(controller)
    assert.equal(snapshot.queue.mirrorDocs, 340)
    // 1 篇没有 PDF 的条目不计入分母：341 条 - 1 无 PDF = 340 可镜像
    assert.equal(snapshot.queue.mirrorTotal, 340)
    assert.equal(snapshot.queue.mirrorNoPdf, 1)
    assert.equal(snapshot.queue.mirrorMissing, 0)
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})

test('metrics 采样：60 秒节流、超过 2000 行截断、坏行跳过', () => {
  const dir = tempDir('metrics')
  try {
    assert.deepEqual(readMetrics(dir), [])
    const now = Date.now()
    let rows = sampleMetrics(dir, { t: now, docs: 1, chunks: 2, ocrPages: 3, pendingPages: 4 })
    assert.equal(rows.length, 1)
    assert.equal(readMetrics(dir).length, 1)

    // 60 秒内再采样：跳过，已有数据不被覆盖
    rows = sampleMetrics(dir, { t: now + 30000, docs: 9, chunks: 9, ocrPages: 9, pendingPages: 9 })
    assert.equal(rows.length, 1)
    assert.equal(readMetrics(dir)[0].docs, 1)

    // 超过 60 秒：追加
    rows = sampleMetrics(dir, { t: now + 60001, docs: 2, chunks: 3, ocrPages: 4, pendingPages: 5 })
    assert.equal(rows.length, 2)
    assert.equal(readMetrics(dir).length, 2)

    // 超过 2000 行：只保留最近 2000 行
    const many = []
    for (let i = 0; i < 2005; i += 1) {
      many.push(JSON.stringify({ t: now + i * 1000, docs: i, chunks: i, ocrPages: i, pendingPages: i }))
    }
    writeFileSync(join(dir, 'metrics.jsonl'), many.join('\n') + '\n', 'utf8')
    rows = sampleMetrics(dir, {
      t: now + 2005 * 1000 + 100000, docs: 1, chunks: 1, ocrPages: 1, pendingPages: 1,
    })
    assert.equal(rows.length, 2000)
    assert.equal(readMetrics(dir).length, 2000)
    // 保留的是"最近 2000 行"：原第 7 行（i=6）成为新首行
    assert.equal(readMetrics(dir)[0].docs, 6)
    assert.equal(existsSync(join(dir, 'metrics.jsonl.tmp')), false)

    // 坏行跳过，合法行照常读出
    writeFileSync(join(dir, 'metrics.jsonl'), '{{{\n' + JSON.stringify({
      t: 1, docs: 1, chunks: 2, ocrPages: 3, pendingPages: 4,
    }) + '\n', 'utf8')
    assert.equal(readMetrics(dir).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('registerUiRoutes：注册 6 条 POST 路由，信封与动作语义正确', async () => {
  const fixture = seedLibrary()
  try {
    const controller = controllerFor(fixture)
    const routes = []
    const connection = {
      fetch: {
        register(definition) {
          routes.push(definition)
          return () => {}
        },
      },
    }
    let injectCalls = 0
    const ctx = {
      logger: { error: () => {} },
      inject(_deps, callback) {
        injectCalls += 1
        callback({
          get: (name) => (name === 'connection' ? connection : undefined),
          effect: (fn) => {
            const dispose = fn()
            return typeof dispose === 'function' ? dispose : () => {}
          },
        })
        return () => {}
      },
    }

    const cleanup = registerUiRoutes(controller, ctx)
    assert.equal(injectCalls, 1)
    assert.equal(routes.length, 7)
    assert.deepEqual(routes.map(route => route.path).sort(), [ROUTE_ACT, ROUTE_CITE, ROUTE_MODELS, ROUTE_SETTINGS, ROUTE_STATE, ROUTE_VAULT_CHECK, ROUTE_VAULT_SET])
    for (const route of routes) {
      assert.deepEqual(route.methods, ['POST'])
      assert.equal(route.requestBody, 'buffered')
      assert.equal(typeof route.fetch, 'function')
    }
    const routeFor = (path) => routes.find(route => route.path === path)

    // state：成功信封 + 契约快照
    const stateResponse = await routeFor(ROUTE_STATE).fetch({})
    const stateEnvelope = await stateResponse.json()
    assert.equal(stateEnvelope.ok, true)
    assert.equal(stateEnvelope.value.index.name, 'bge-m3-latest-1024')
    assert.equal(stateEnvelope.value.ocr.pendingPages, 15)

    // act：非法 action → bad-request 信封
    const badAct = await routeFor(ROUTE_ACT).fetch({ json: async () => ({ action: 'boom' }) })
    const badActEnvelope = await badAct.json()
    assert.equal(badActEnvelope.ok, false)
    assert.equal(badActEnvelope.error.code, 'bad-request')

    // act sync：立即返回"已开始"，不阻塞
    const syncAct = await routeFor(ROUTE_ACT).fetch({ json: async () => ({ action: 'sync' }) })
    const syncEnvelope = await syncAct.json()
    assert.equal(syncEnvelope.ok, true)
    assert.match(syncEnvelope.value.message, /已开始同步/)

    // settings：保存 patch 到 settings-ui.json，返回应用后的新 Settings
    const settingsResponse = await routeFor(ROUTE_SETTINGS).fetch({ json: async () => ({ patch: { ocrDpi: 200 } }) })
    const settingsEnvelope = await settingsResponse.json()
    assert.equal(settingsEnvelope.ok, true)
    assert.equal(settingsEnvelope.value.ocrDpi, 200)
    assert.equal(readSettingsOverride(fixture.libraryDir).ocrDpi, 200)

    // settings：MinerU Token 只进覆盖文件，响应不回显明文；空串表示清除
    const tokenSet = await routeFor(ROUTE_SETTINGS).fetch({ json: async () => ({ patch: { mineruApiToken: 'secret-token-xyz' } }) })
    const tokenSetEnvelope = await tokenSet.json()
    assert.equal(tokenSetEnvelope.ok, true)
    assert.equal(tokenSetEnvelope.value.mineruApiTokenSet, true)
    assert.equal(Object.prototype.hasOwnProperty.call(tokenSetEnvelope.value, 'mineruApiToken'), false)
    assert.equal(readSettingsOverride(fixture.libraryDir).mineruApiToken, 'secret-token-xyz')
    const tokenClear = await routeFor(ROUTE_SETTINGS).fetch({ json: async () => ({ patch: { mineruApiToken: '' } }) })
    const tokenClearEnvelope = await tokenClear.json()
    assert.equal(tokenClearEnvelope.ok, true)
    assert.equal(tokenClearEnvelope.value.mineruApiTokenSet, false)
    assert.equal(Object.prototype.hasOwnProperty.call(readSettingsOverride(fixture.libraryDir), 'mineruApiToken'), false)

    // settings：坏 patch → bad-request，不落盘
    const badSettings = await routeFor(ROUTE_SETTINGS).fetch({ json: async () => ({ patch: 42 }) })
    const badSettingsEnvelope = await badSettings.json()
    assert.equal(badSettingsEnvelope.ok, false)
    assert.equal(badSettingsEnvelope.error.code, 'bad-request')

    // vault-check：候选目录不是完整 Obsidian 库 → 返回逐项报告（ok:false），但不写任何文件
    const vaultCheck = await routeFor(ROUTE_VAULT_CHECK).fetch({ json: async () => ({ path: fixture.vault }) })
    const vaultCheckEnvelope = await vaultCheck.json()
    assert.equal(vaultCheckEnvelope.ok, true)
    assert.equal(vaultCheckEnvelope.value.ok, false)
    assert.equal(vaultCheckEnvelope.value.path, fixture.vault)
    assert.ok(Array.isArray(vaultCheckEnvelope.value.checks))
    assert.ok(vaultCheckEnvelope.value.checks.some(item => item.id === 'obsidian' && item.level === 'error'))
    assert.ok(vaultCheckEnvelope.value.checks.some(item => item.id === 'index'))

    // vault-set：检测未通过 → saved:false，不写覆盖文件
    const vaultSet = await routeFor(ROUTE_VAULT_SET).fetch({ json: async () => ({ path: fixture.vault }) })
    const vaultSetEnvelope = await vaultSet.json()
    assert.equal(vaultSetEnvelope.ok, true)
    assert.equal(vaultSetEnvelope.value.saved, false)
    assert.equal(Object.prototype.hasOwnProperty.call(readSettingsOverride(fixture.libraryDir), 'vaultPath'), false)

    // vault-set：空路径 → bad-request
    const vaultBad = await routeFor(ROUTE_VAULT_SET).fetch({ json: async () => ({ path: '   ' }) })
    const vaultBadEnvelope = await vaultBad.json()
    assert.equal(vaultBadEnvelope.ok, false)
    assert.equal(vaultBadEnvelope.error.code, 'bad-request')

    // models：Ollama 不可用 → 空数组
    const modelsResponse = await routeFor(ROUTE_MODELS).fetch({})
    const modelsEnvelope = await modelsResponse.json()
    assert.equal(modelsEnvelope.ok, true)
    assert.deepEqual(modelsEnvelope.value, { vision: [], embedding: [] })

    // 清理函数可重复调用
    assert.doesNotThrow(() => {
      cleanup()
      cleanup()
    })
  } finally {
    rmSync(fixture.vault, { recursive: true, force: true })
  }
})

test('registerUiRoutes：connection 不存在时静默跳过且清理安全', () => {
  let injected = 0
  const ctx = {
    logger: { error: () => {} },
    inject(_deps, callback) {
      injected += 1
      callback({ get: () => null, effect: () => () => {} })
      return () => {}
    },
  }
  const cleanup = registerUiRoutes({ state: () => ({}), settings: {} }, ctx)
  assert.equal(injected, 1)
  assert.equal(typeof cleanup, 'function')
  assert.doesNotThrow(() => {
    cleanup()
    cleanup()
  })
  // 没有 ctx 时也只返回空清理函数
  const noop = registerUiRoutes({}, undefined)
  assert.doesNotThrow(() => noop())
})

test('Snapshot.progress：新鲜进度 → running，当前文献/页码透传', async () => {
  const fixture = seedLibrary()
  try {
    const controller = controllerFor(fixture)
    const now = Date.now()
    writeFileSync(join(fixture.libraryDir, 'progress.json'), JSON.stringify({
      state: 'running',
      action: 'index',
      docId: 'KCFYG7KU',
      title: '无线电电子学计量',
      docIndex: 2,
      docTotal: 32,
      phase: 'extract:page',
      pages: { done: 55, total: 972, ocrDone: 40, ocrTotal: 966 },
      lastPage: { no: 55, ocr: true, cached: false, seconds: 42.5 },
      startedAt: new Date(now - 60000).toISOString(),
      updatedAt: new Date(now - 1000).toISOString(),
    }), 'utf8')

    const snapshot = await buildSnapshot(controller)
    assert.equal(snapshot.progress.state, 'running')
    assert.equal(snapshot.progress.docId, 'KCFYG7KU')
    assert.equal(snapshot.progress.title, '无线电电子学计量')
    assert.equal(snapshot.progress.docIndex, 2)
    assert.equal(snapshot.progress.docTotal, 32)
    assert.equal(snapshot.progress.phase, 'extract:page')
    assert.deepEqual(snapshot.progress.pages, { done: 55, total: 972, ocrDone: 40, ocrTotal: 966 })
    assert.equal(snapshot.progress.lastPage.no, 55)
    // 进度新鲜 → 即使 ocrPages 这一分钟没增长也算在跑
    assert.equal(snapshot.ocr.running, true)
    // 趋势里已有 3 个采样点 → 仍用中位数速率（60 秒/页），不被单页耗时覆盖
    assert.equal(snapshot.ocr.secPerPage, 60)
  } finally {
    rmSync(fixture.vault, { recursive: true, force: true })
  }
})

test('Snapshot.progress：写着 running 但两分钟没更新 → stale，running 为 false', async () => {
  const fixture = seedLibrary()
  try {
    const controller = controllerFor(fixture)
    const stale = Date.now() - 10 * 60 * 1000
    writeFileSync(join(fixture.libraryDir, 'progress.json'), JSON.stringify({
      state: 'running',
      action: 'index',
      docId: '2YCBVG2H',
      title: 'LabVIEW 虚拟仪器项目开发与实践',
      docIndex: 1,
      docTotal: 32,
      phase: 'extract:page',
      pages: { done: 1183, total: 1183, ocrDone: 54, ocrTotal: 54 },
      lastPage: { no: 1183, ocr: true, cached: true, seconds: 0 },
      startedAt: new Date(stale).toISOString(),
      updatedAt: new Date(stale).toISOString(),
    }), 'utf8')

    const snapshot = await buildSnapshot(controller)
    assert.equal(snapshot.progress.state, 'stale')
    assert.equal(snapshot.ocr.running, false)
    // 进度里带着"上次停在哪"，面板不至于一片空白
    assert.equal(snapshot.progress.docId, '2YCBVG2H')
    assert.equal(snapshot.progress.pages.done, 1183)
  } finally {
    rmSync(fixture.vault, { recursive: true, force: true })
  }
})

test('Snapshot.ocr：没有趋势采样时用最近一页耗时兜底算速率和 ETA', async () => {
  const vault = tempDir('fallback')
  const libraryDir = join(vault, '.dsh', 'runtime', 'library')
  const baseDir = join(vault, '04Embedded-vector')
  try {
    mkdirSync(libraryDir, { recursive: true })
    mkdirSync(baseDir, { recursive: true })
    writeFileSync(join(baseDir, 'docs.jsonl'), JSON.stringify({ docId: 'A', fingerprint: 'f', needsOcr: 100 }) + '\n', 'utf8')
    const now = Date.now()
    writeFileSync(join(libraryDir, 'progress.json'), JSON.stringify({
      state: 'running',
      docId: 'A',
      phase: 'extract:page',
      pages: { done: 3, total: 100, ocrTotal: 100, ocrDone: 3 },
      lastPage: { no: 3, ocr: true, cached: false, seconds: 36 },
      updatedAt: new Date(now - 500).toISOString(),
    }), 'utf8')
    const controller = {
      vaultPath: vault,
      libraryDir,
      baseDir,
      busy: 'index',
      state: () => ({ paused: false }),
      settings: resolveLibrarySettings({ ollamaBaseUrl: 'http://127.0.0.1:1' }, { vaultPath: vault, zoteroDataDir: '' }),
    }
    const snapshot = await buildSnapshot(controller)
    assert.equal(snapshot.ocr.secPerPage, 36)
    // 100 页 * 36 秒 / 3600 = 1 小时
    assert.equal(snapshot.ocr.etaHours, 1)
    assert.equal(snapshot.ocr.running, true)
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})
