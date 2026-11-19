import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MineruClient,
  MineruError,
  classifyMineruCode,
  contentListFromZip,
  pagesFromContentList,
  readZipEntries,
} from '../dist/library/mineru-client.js'
import {
  emptyUsage,
  localDayKey,
  quotaView,
  readUsage,
  recordUsage,
  tokenExpiry,
  tokenFingerprint,
  writeUsage,
} from '../dist/library/mineru-quota.js'
import {
  BLANK_INK_RATIO,
  MINERU_AUTO_LOCAL_PAGES,
  MineruDecisionError,
  groupPageRanges,
  resolveOcrProvider,
} from '../dist/library/pipeline.js'
import { clearSettingsOverride, readSettingsOverride, resolveLibrarySettings, writeSettingsOverride } from '../dist/library/settings.js'
import { mineruView, promptView, settingsView, tokenExpiryView } from '../dist/library/ui.js'

function tempDir(tag) {
  return mkdtempSync(join(tmpdir(), 'oke-mineru-' + tag + '-'))
}

/** 最小 ZIP（store 方法，无压缩、不校验 CRC）——只给 readZipEntries 用。 */
function buildStoreZip(files) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8')
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8) // store
    local.writeUInt32LE(0, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, nameBuf, data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10) // store
    central.writeUInt32LE(0, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)
    offset += 30 + nameBuf.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const localPart = Buffer.concat(locals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Object.keys(files).length, 8)
  eocd.writeUInt16LE(Object.keys(files).length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(localPart.length, 16)
  return Buffer.concat([localPart, cd, eocd])
}

function fakeFetch(routes) {
  const calls = []
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), method: String(init.method || 'GET'), body: init.body })
    for (const route of routes) {
      if (route.match(String(url), String(init.method || 'GET'))) {
        const result = await route.reply(String(url), init)
        callCount[route.name] = (callCount[route.name] || 0) + 1
        return result
      }
    }
    return new Response('not found', { status: 404 })
  }
  const callCount = {}
  return { impl, calls, callCount }
}

test('额度账本：按本地日累计、跨天归零并保留历史、Token 指纹不外泄', () => {
  const dir = tempDir('quota')
  try {
    const now = new Date(2026, 10, 7, 10, 0, 0).getTime()
    assert.deepEqual(readUsage(dir, now), { ...emptyUsage(now), history: [] })
    const first = recordUsage(dir, { pages: 120, files: 1, token: 'token-abc', now })
    assert.equal(first.day, '2026-11-07')
    assert.equal(first.pages, 120)
    assert.equal(first.files, 1)
    assert.equal(first.tokenFingerprint, tokenFingerprint('token-abc'))
    const second = recordUsage(dir, { pages: 30, token: 'token-abc', now })
    assert.equal(second.pages, 150)
    assert.equal(second.files, 2)
    const view = quotaView(dir, 200, now)
    assert.equal(view.pages, 150)
    assert.equal(view.limit, 200)
    assert.equal(view.remaining, 50)
    assert.equal(view.exhausted, false)
    // 第二天同一时间：当日归零，昨日进入历史
    const nextDay = new Date(2026, 10, 8, 9, 0, 0).getTime()
    const rolled = readUsage(dir, nextDay)
    assert.equal(rolled.day, '2026-11-08')
    assert.equal(rolled.pages, 0)
    assert.deepEqual(rolled.history.map(row => row.day), ['2026-11-07'])
    assert.equal(quotaView(dir, 200, nextDay).remaining, 200)
    // 落盘后再读仍一致
    writeUsage(dir, rolled)
    assert.equal(readUsage(dir, nextDay).pages, 0)
    assert.equal(localDayKey(now), '2026-11-07')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Token 指纹 / JWT 到期时间：非 JWT 返回 null', () => {
  assert.equal(tokenFingerprint(''), '')
  assert.match(tokenFingerprint('abc'), /^[0-9a-f]{12}$/)
  assert.equal(tokenExpiry('not-a-jwt'), null)
  const payload = Buffer.from(JSON.stringify({ exp: 1893456000 }), 'utf8').toString('base64url')
  const expires = tokenExpiry('header.' + payload + '.sig')
  assert.equal(expires, new Date(1893456000 * 1000).toISOString())
})

test('Token 到期视图：JWT 用真实 exp，opaque Token 按保存时间 + 90 天估算', () => {
  const payload = Buffer.from(JSON.stringify({ exp: 1893456000 }), 'utf8').toString('base64url')
  const fromJwt = tokenExpiryView('header.' + payload + '.sig', '2020-01-01T00:00:00.000Z')
  assert.equal(fromJwt.estimated, false)
  assert.equal(fromJwt.at, new Date(1893456000 * 1000).toISOString())

  const opaque = tokenExpiryView('sk-1NWFDdfHc9ywexKzEFRo8VZhvdorL6UIKgy0s5CmNsEa2si3', '2026-11-07T08:46:00.000Z')
  assert.equal(opaque.estimated, true)
  assert.equal(opaque.at, new Date(Date.parse('2026-11-07T08:46:00.000Z') + 90 * 86400000).toISOString())

  // 环境变量提供的 Token 没有保存时间：到期未知，不能瞎报一个日期。
  const unknown = tokenExpiryView('sk-env', '')
  assert.equal(unknown.at, null)
  assert.equal(unknown.estimated, false)
})

test('settingsView 去敏同时给出 90 天估算到期时间', () => {
  const view = settingsView({
    mineruApiToken: 'sk-opaque',
    mineruTokenSetAt: '2026-11-07T08:46:00.000Z',
  })
  assert.equal(view.mineruApiTokenSet, true)
  assert.doesNotMatch(JSON.stringify(view), /sk-opaque/)
  assert.equal(view.mineruTokenExpiresEstimated, true)
  assert.equal(view.mineruTokenExpiresAt, new Date(Date.parse('2026-11-07T08:46:00.000Z') + 90 * 86400000).toISOString())
})

test('MinerU 错误码映射：Token/额度是致命决策，页数/体积是单篇失败', () => {
  assert.equal(classifyMineruCode('A0202').code, 'MINERU_TOKEN_INVALID')
  assert.equal(classifyMineruCode('A0211').code, 'MINERU_TOKEN_EXPIRED')
  assert.equal(classifyMineruCode('-60018').code, 'MINERU_QUOTA_EXHAUSTED')
  assert.equal(classifyMineruCode('-60006').code, 'MINERU_TOO_MANY_PAGES')
  assert.equal(classifyMineruCode('-60005').code, 'MINERU_FILE_TOO_LARGE')
  assert.match(classifyMineruCode('-60010').message, /解析失败/)
})

test('OCR 后端解析：auto 看 Token，显式与运行期覆盖优先', () => {
  assert.equal(resolveOcrProvider({ ocrProvider: 'auto', mineruApiToken: '' }), 'ollama')
  assert.equal(resolveOcrProvider({ ocrProvider: 'auto', mineruApiToken: 't' }), 'mineru')
  assert.equal(resolveOcrProvider({ ocrProvider: 'ollama', mineruApiToken: 't' }), 'ollama')
  assert.equal(resolveOcrProvider({ ocrProvider: 'mineru', mineruApiToken: '' }), 'mineru')
  assert.equal(resolveOcrProvider({ ocrProvider: 'mineru', mineruApiToken: 't' }, 'ollama'), 'ollama')
})

test('缺文本页段：连续页合并、不夹带文本页、单段不超过上限', () => {
  assert.deepEqual(groupPageRanges([5, 6, 7, 9, 20], 200), [
    { start: 5, end: 7 },
    { start: 9, end: 9 },
    { start: 20, end: 20 },
  ])
  assert.deepEqual(groupPageRanges([1, 2, 3, 4, 5], 2), [
    { start: 1, end: 2 },
    { start: 3, end: 4 },
    { start: 5, end: 5 },
  ])
  assert.deepEqual(groupPageRanges([], 200), [])
  assert.deepEqual(groupPageRanges([7, 7, 8], 200), [{ start: 7, end: 8 }])
})

test('ZIP 读取与内容列表：按 page_idx 还原每页文本', () => {
  const contentList = [
    { type: 'text', page_idx: 0, text: '第一页正文' },
    { type: 'table', page_idx: 0, table_caption: ['表 1'], table_body: '<table><tr><td>1</td></tr></table>' },
    { type: 'image', page_idx: 1, image_caption: ['图 1'] },
    { type: 'text', page_idx: 2, text: '第三页正文' },
  ]
  const zip = buildStoreZip({ 'abc_content_list.json': JSON.stringify(contentList) })
  const entries = readZipEntries(zip, name => name.endsWith('content_list.json'))
  assert.equal(entries.size, 1)
  const parsed = contentListFromZip(zip)
  assert.equal(parsed.length, 4)
  const pages = pagesFromContentList(parsed)
  assert.match(pages.get(0), /第一页正文/)
  assert.match(pages.get(0), /表 1/)
  assert.match(pages.get(1), /图 1/)
  assert.match(pages.get(2), /第三页正文/)
})

test('MinerU 客户端：申请上传→PUT→轮询→下载 zip；token 缺失直接拒绝', async () => {
  const dir = tempDir('client')
  try {
    const file = join(dir, 'chunk.pdf')
    writeFileSync(file, Buffer.from('%PDF-1.4 test'))
    const zip = buildStoreZip({
      'x_content_list.json': JSON.stringify([{ type: 'text', page_idx: 0, text: 'MinerU 识别文本' }]),
    })
    const routes = [
      {
        name: 'create',
        match: (url, method) => method === 'POST' && url.endsWith('/api/v4/file-urls/batch'),
        reply: () => Response.json({ code: 0, data: { batch_id: 'b1', file_urls: ['https://upload.example/put/1'] } }),
      },
      {
        name: 'upload',
        match: (url, method) => method === 'PUT' && url === 'https://upload.example/put/1',
        reply: () => new Response('', { status: 200 }),
      },
      {
        name: 'poll',
        match: (url, method) => method === 'GET' && url.includes('/api/v4/extract-results/batch/b1'),
        reply: () => Response.json({
          code: 0,
          data: { extract_result: [{ task_id: 't1', state: 'done', full_zip_url: 'https://cdn.example/result.zip' }] },
        }),
      },
      {
        name: 'zip',
        match: (url, method) => method === 'GET' && url === 'https://cdn.example/result.zip',
        reply: () => new Response(zip, { status: 200 }),
      },
    ]
    const fake = fakeFetch(routes)
    const client = new MineruClient({
      baseUrl: 'https://mineru.example',
      token: 'token-1',
      fetchImpl: fake.impl,
      pollIntervalMs: 1,
      sleepImpl: async () => {},
    })
    const result = await client.parseFile({ filePath: file, fileName: 'x.pdf', modelVersion: 'vlm', language: 'ch' })
    assert.equal(result.batchId, 'b1')
    assert.equal(result.taskId, 't1')
    assert.equal(result.pages.get(0), 'MinerU 识别文本')
    assert.equal(fake.callCount.create, 1)
    assert.equal(fake.callCount.poll, 1)
    assert.equal(fake.callCount.zip, 1)
    // 请求头里有 Bearer，但测试输出不包含 Token 明文以外的敏感字段
    assert.equal(fake.calls[0].method, 'POST')

    const noToken = new MineruClient({ baseUrl: 'https://mineru.example', token: '' })
    await assert.rejects(
      () => noToken.parseFile({ filePath: file, fileName: 'x.pdf' }),
      error => error instanceof MineruError && error.code === 'MINERU_TOKEN_INVALID',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MinerU 轮询 failed 会映射成可操作错误', async () => {
  const dir = tempDir('failed')
  try {
    const file = join(dir, 'chunk.pdf')
    writeFileSync(file, Buffer.from('%PDF'))
    const routes = [
      { name: 'create', match: (url, method) => method === 'POST', reply: () => Response.json({ code: 0, data: { batch_id: 'b2', file_urls: ['https://u/1'] } }) },
      { name: 'upload', match: (url, method) => method === 'PUT', reply: () => new Response('', { status: 200 }) },
      {
        name: 'poll',
        match: (url, method) => method === 'GET',
        reply: () => Response.json({ code: 0, data: { extract_result: [{ task_id: 't2', state: 'failed', err_code: -60010, err_msg: '解析失败' }] } }),
      },
    ]
    const fake = fakeFetch(routes)
    const client = new MineruClient({ baseUrl: 'https://mineru.example', token: 't', fetchImpl: fake.impl, sleepImpl: async () => {} })
    await assert.rejects(
      () => client.parseFile({ filePath: file, fileName: 'x.pdf' }),
      error => error instanceof MineruError && error.code === 'MINERU_PARSE_FAILED' && /解析失败/.test(error.message),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MinerU 决策错误：携带页数与剩余额度，交给面板气泡', () => {
  const error = new MineruDecisionError({ kind: 'quota', pagesNeeded: 20, pagesRemaining: 3, dailyLimit: 2000 })
  assert.equal(error.code, 'MINERU_DECISION')
  assert.equal(error.payload.pagesNeeded, 20)
  assert.match(error.message, /确认/)
})

test('小批量缺页自动兜底：阈值与空白页墨迹阈值是明确常量', () => {
  // 扫描书里整页图版/图谱 MinerU 常拿不到文本；只有 1~20 页时自动用本地 OCR 补，
  // 不再弹气泡打断用户（超过阈值才让用户决定整篇改走本地 OCR）。
  assert.equal(MINERU_AUTO_LOCAL_PAGES, 20)
  assert.equal(BLANK_INK_RATIO, 0.01)
})

test('设置：Token 只存覆盖文件、视图不回显明文、可清除', () => {
  const lib = tempDir('settings')
  try {
    writeSettingsOverride(lib, { mineruApiToken: 'secret-token-1', ocrProvider: 'mineru', mineruDailyPageLimit: 300 })
    const resolved = resolveLibrarySettings(undefined, { vaultPath: '', zoteroDataDir: '' })
    // 注：resolve 的 override 目录来自 vaultPath；这里直接检查覆盖文件与 settingsView 的去敏行为。
    assert.equal(readSettingsOverride(lib).mineruApiToken, 'secret-token-1')
    const view = settingsView({ ...resolved, mineruApiToken: 'secret-token-1' })
    assert.equal(Object.prototype.hasOwnProperty.call(view, 'mineruApiToken'), false)
    assert.equal(view.mineruApiTokenSet, true)
    assert.match(view.mineruTokenFingerprint, /^[0-9a-f]{12}$/)
    clearSettingsOverride(lib, ['mineruApiToken'])
    assert.equal(Object.prototype.hasOwnProperty.call(readSettingsOverride(lib), 'mineruApiToken'), false)
  } finally {
    rmSync(lib, { recursive: true, force: true })
  }
})

test('控制器：回答 MinerU 决策——选否则暂停自动同步并清空气泡', async () => {
  const { createLibraryController } = await import('../dist/library/controller.js')
  const { readState, updateState } = await import('../dist/library/state.js')
  const vault = tempDir('decision')
  try {
    const libraryDir = join(vault, '.dsh', 'runtime', 'library')
    const controller = createLibraryController({
      ctx: {},
      vaultPath: vault,
      libraryDir,
      settings: {
        zoteroDataDir: '', embedModel: 'bge-m3:latest', ocrModel: 'deepseek-ocr:latest',
        ollamaBaseUrl: 'http://127.0.0.1:1', mineruApiToken: 'fake', mineruDecisionTimeoutMs: 0,
      },
    })
    updateState(libraryDir, {
      pendingDecision: { kind: 'quota', message: '额度不足', at: new Date().toISOString(), pagesNeeded: 10, pagesRemaining: 1 },
    })
    assert.equal(controller.pendingDecision().kind, 'quota')
    const stop = controller.respondToMineruDecision(false)
    assert.equal(stop.action, 'stopped')
    assert.equal(controller.pendingDecision(), null)
    assert.equal(readState(libraryDir).paused, true)

    // 选"是"：清空气泡，返回 continue（真正的续跑由面板触发 index）
    updateState(libraryDir, {
      pendingDecision: { kind: 'token', message: 'Token 无效', at: new Date().toISOString() },
      paused: false,
    })
    const cont = controller.respondToMineruDecision(true)
    assert.equal(cont.action, 'continue')
    assert.equal(controller.pendingDecision(), null)
    assert.equal(readState(libraryDir).paused, false)
    // 选"是"要落盘一份"本次改用本地 OCR"：面板重启/别的任务正在跑时也能认领，
    // 否则用户点了"是"却什么都没发生（旧版就是这样卡住的）。
    assert.equal(readState(libraryDir).ocrOverride.provider, 'ollama')
    // Token/额度问题整轮改走本地 OCR；解析失败只补出问题的那一篇。
    assert.equal(readState(libraryDir).ocrOverride.docId || '', '')

    updateState(libraryDir, {
      pendingDecision: { kind: 'failed', message: '仍有 1 页没有文本', docId: 'SCAN0002', at: new Date().toISOString() },
      paused: false,
    })
    const failed = controller.respondToMineruDecision(true)
    assert.equal(failed.action, 'continue')
    assert.equal(readState(libraryDir).ocrOverride.docId, 'SCAN0002')
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})

test('控制器：等待 MinerU 决策时不再启动事件同步，避免气泡被“任务在跑”挡住', async () => {
  const { createLibraryController } = await import('../dist/library/controller.js')
  const { readState, updateState } = await import('../dist/library/state.js')
  const vault = tempDir('decision-wait')
  try {
    const libraryDir = join(vault, '.dsh', 'runtime', 'library')
    const controller = createLibraryController({
      ctx: {},
      vaultPath: vault,
      libraryDir,
      settings: {
        zoteroDataDir: '', embedModel: 'bge-m3:latest', ocrModel: 'deepseek-ocr:latest',
        ollamaBaseUrl: 'http://127.0.0.1:1', mineruApiToken: 'fake', mineruDecisionTimeoutMs: 0,
      },
    })
    updateState(libraryDir, {
      pendingDecision: { kind: 'failed', message: '仍有 1 页没有文本', at: new Date().toISOString() },
    })
    const result = await controller.onEvent({ at: new Date().toISOString() })
    assert.equal(result.suppressed, true)
    assert.equal(String(result.reason || ''), 'waiting-decision')
    // 只累计变更次数，没有真跑同步（没有服务时 runSync 会报缺服务）。
    assert.equal(Number(readState(libraryDir).pendingEvents), 1)
    assert.equal(readState(libraryDir).lastRunAt || null, null)
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})

test('Snapshot：pendingDecision 转成 prompt 气泡，mineru 视图标记 waiting', async () => {
  const { buildSnapshot } = await import('../dist/library/ui.js')
  const vault = tempDir('prompt')
  try {
    const libraryDir = join(vault, '.dsh', 'runtime', 'library')
    const baseDir = join(vault, '04Embedded-vector')
    mkdirSync(libraryDir, { recursive: true })
    mkdirSync(baseDir, { recursive: true })
    const pending = {
      kind: 'quota', message: '额度不足，是否改用 Ollama？', docId: 'SCAN0001', title: '扫描测试',
      pagesNeeded: 20, pagesRemaining: 3, dailyLimit: 2000, day: '2026-11-07',
      rawCode: '-60018', at: '2026-11-07T06:00:00.000Z',
    }
    const controller = {
      vaultPath: vault,
      libraryDir,
      baseDir,
      busy: null,
      state: () => ({ paused: false, pendingDecision: pending }),
      settings: resolveLibrarySettings({ ollamaBaseUrl: 'http://127.0.0.1:1' }, { vaultPath: vault, zoteroDataDir: '' }),
    }
    const snapshot = await buildSnapshot(controller)
    assert.equal(snapshot.prompt.kind, 'quota')
    assert.equal(snapshot.prompt.pagesNeeded, 20)
    assert.equal(snapshot.prompt.pagesRemaining, 3)
    assert.equal(snapshot.mineru.waiting, true)
    assert.equal(Object.prototype.hasOwnProperty.call(snapshot.mineru, 'mineruApiToken'), false)
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})

test('面板视图：MinerU 额度与待确认气泡字段（绝不含 Token）', () => {
  const dir = tempDir('view')
  try {
    const controller = {
      libraryDir: dir,
      mineruStatus: () => ({
        provider: 'mineru', enabled: true, tokenSet: true, tokenFingerprint: 'abcdef123456',
        tokenExpiresAt: '2027-01-01T00:00:00.000Z', day: '2026-11-07', pagesToday: 10,
        filesToday: 1, dailyPageLimit: 2000, remainingPages: 1990, exhausted: false,
        resetAt: '2026-11-08T00:00:00.000Z', waiting: true, lastError: '额度不足',
      }),
    }
    const fromController = mineruView(controller, {}, {})
    assert.equal(fromController.tokenSet, true)
    assert.equal(fromController.remainingPages, 1990)
    assert.equal(Object.prototype.hasOwnProperty.call(fromController, 'mineruApiToken'), false)
    const fromSettings = mineruView({ libraryDir: dir }, { mineruApiToken: 'secret', ocrProvider: 'auto' }, {})
    assert.equal(fromSettings.enabled, true)
    assert.equal(fromSettings.tokenSet, true)
    assert.equal(Object.prototype.hasOwnProperty.call(fromSettings, 'mineruApiToken'), false)
    const prompt = promptView({ kind: 'quota', message: '额度不足', docId: 'A', pagesNeeded: 20, pagesRemaining: 3, dailyLimit: 2000 })
    assert.equal(prompt.kind, 'quota')
    assert.equal(prompt.pagesNeeded, 20)
    // MinerU 解析失败也是一种独立决策：界面按 failed 显示“改用本地 OCR / 保持空闲”。
    const failed = promptView({ kind: 'failed', message: 'MinerU 无法完成本篇解析', docId: 'B' })
    assert.equal(failed.kind, 'failed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('/obsidian <问题>：协议走注入上下文消息，用户原话单独原样投递', async () => {
  const { obsidianProtocolMessage, obsidianQuestionMessage } = await import('../dist/library/controller.js')
  // 命令处理器返回的文本不会进入模型上下文；协议与用户原话必须分两条消息投递，
  // 否则界面上看起来就是用户自己的提示词被改写了。
  const protocol = obsidianProtocolMessage()
  assert.equal(protocol.role, 'user')
  // 非 user 来源 → 客户端渲染成可折叠的「注入上下文」行，而不是用户气泡。
  assert.notEqual(protocol.source.kind, 'user')
  assert.equal(typeof protocol.id, 'string')
  assert.ok(protocol.id.length >= 8)
  assert.equal(protocol.content.length, 1)
  assert.equal(protocol.content[0].type, 'text')
  assert.match(protocol.content[0].text, /lit_search/)
  // 原 /obsidian-qa 技能的问答协议已内联到这里（命令统一为 /obsidian）。
  assert.match(protocol.content[0].text, /库里没找到/)
  assert.match(protocol.content[0].text, /不.*编造|绝不编造/)
  assert.match(protocol.content[0].text, /citation|citekey/)

  const question = obsidianQuestionMessage('  我库里哪篇讲了海杂波建模？ ')
  assert.equal(question.role, 'user')
  assert.equal(question.source.kind, 'user')
  assert.notEqual(question.id, protocol.id)
  // 用户原话逐字保留：不能被协议改写、加前缀或加后缀。
  assert.deepEqual(question.content, [{ type: 'text', text: '我库里哪篇讲了海杂波建模？' }])
  // 空问题也要能安全构造（命令层会先拦空输入，这里只保证不抛）。
  assert.equal(obsidianQuestionMessage(undefined).content[0].text, '')
})

test('/obsidian 命令：协议经 agent.inject 注入、原话经 steer 投递；子命令不投递；无 agent 上下文时明确报错', async () => {
  const { createLibraryController, registerLibrary } = await import('../dist/library/controller.js')
  const registered = []
  const commandsService = { register(definition) { registered.push(definition); return () => {} } }
  const ctx = {
    get: name => (name === 'commands' ? commandsService : null),
    tools: { register() { return () => {} } },
  }
  const vault = tempDir('obsidian-command')
  try {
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
    const command = registered.find(item => item.name === 'obsidian')
    assert.ok(command, '应注册 /obsidian 命令')
    const steered = []
    const injected = []
    const result = await command.handler({
      agent: {
        steer(message) { steered.push(message) },
        inject(message) { injected.push(message) },
      },
      rawInput: ' 我库里哪篇讲了海杂波？ ',
      signal: new AbortController().signal,
    })
    assert.equal(result.kind, 'success')
    // 协议：agent.inject 投递，非 user 来源（客户端渲染成可折叠的注入上下文行）。
    assert.equal(injected.length, 1)
    assert.notEqual(injected[0].source.kind, 'user')
    assert.match(injected[0].content[0].text, /lit_search/)
    // 用户原话：单独一条 user 消息，逐字保留（不加协议、不改写）。
    assert.equal(steered.length, 1)
    assert.equal(steered[0].role, 'user')
    assert.equal(steered[0].source.kind, 'user')
    assert.equal(steered[0].content[0].text, '我库里哪篇讲了海杂波？')
    // 没有 inject 的旧 agent：协议退化为 steer 投递，顺序仍是协议在前、原话在后。
    const fallbackSteered = []
    const fallback = await command.handler({
      agent: { steer(message) { fallbackSteered.push(message) } },
      rawInput: '合成孔径雷达回波怎么建模？',
      signal: new AbortController().signal,
    })
    assert.equal(fallback.kind, 'success')
    assert.equal(fallbackSteered.length, 2)
    assert.equal(fallbackSteered[0].source.kind, 'obsidian-library-qa')
    assert.equal(fallbackSteered[1].source.kind, 'user')
    assert.equal(fallbackSteered[1].content[0].text, '合成孔径雷达回波怎么建模？')
    // 子命令（如 status）走命令结果，不往模型里塞用户消息。
    const status = await command.handler({
      agent: {
        steer() { throw new Error('status 不该 steer') },
        inject() { throw new Error('status 不该 inject') },
      },
      rawInput: 'status',
      signal: new AbortController().signal,
    })
    assert.equal(status.kind, 'success')
    // 没有 agent 上下文：必须明确报错并给出替代做法，不能静默只跑本地检索。
    const noAgent = await command.handler({
      rawInput: '我库里哪篇讲了海杂波？',
      signal: new AbortController().signal,
    })
    assert.equal(noAgent.kind, 'error')
    assert.match(noAgent.text, /agent|聊天里提问/)
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})
