/**
 * 文献子系统的可配置项：插件配置卡（schemastery 等价物）+ 地址自动发现的结果合并。
 *
 * 这里刻意不 import `@deepseek-ai/schemastery`：本插件以「本地目录链接」的方式装进
 * profile，Node 会按真实路径（`E:\tasks\...`）解析依赖，链接包里的第三方 import 会
 * 解析不到。所以按 DSH 自己的 Standard-Schema 约定手写一个无依赖的 Config 描述符，
 * 与 dsh-ops 等内置插件的写法保持一致。
 *
 * @module dsh-obsidian-knowledge-evo/library/settings
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { detectObsidianVault, detectZoteroDataDir, VECTOR_DIR } from './detect.js'

export const LIBRARY_DEFAULTS = Object.freeze({
  zoteroDataDir: '',
  vaultPath: '',
  ocrModel: 'deepseek-ocr:latest',
  embedModel: 'bge-m3:latest',
  ollamaBaseUrl: 'http://127.0.0.1:11434',
  pythonExe: '',
  layoutModelPath: '',
  ocrDpi: 150,
  ocrEnabled: true,
  // 单页 OCR 超时：一页几十秒是常态，10 分钟还没回包就判这一页失败、下一轮再试。
  // 0 表示单页不设限（只靠 ocrStallTimeoutMs 的停滞看门狗兜底）。
  ocrTimeoutMs: 600000,
  // 停滞看门狗：python 子进程这么久没有任何输出就杀掉，队列继续下一篇。
  ocrStallTimeoutMs: 300000,
  // 抽图时为"没有内嵌图片"的页兜底渲染整页 PNG。扫描版 PDF 等于每页都存一张
  // 150dpi 整页图，同步会慢到分钟级/篇、图库涨到 GB 级；默认关，需要整页图时再开。
  figurePageFallback: false,
  // 图注识别（pymupdf.layout 版面模型）CPU 上约 1 秒/页，300+ 页的 PDF 要几分钟；
  // 默认关，只抽图片不做图注；需要图注时再开。
  figureCaptions: false,
  chunkChars: 900,
  embedBatch: 8,
  debounceMs: 5000,
  // 同步时把 Zotero 全库导出成 03Reference/library.bib（citekey 与笔记一致）。
  // 关掉后 bib 保持现状、不再更新；其它 *.bib 文件永不触碰。
  syncBib: true,
  // 启动时不自动补跑同步/索引：DSH 打开就自动开任务会让人措手不及，
  // 也可能在用户没打算用文献库时占用 MinerU 额度。需要时点「开始/继续任务」。
  autoSyncOnStart: false,
  // ── OCR 后端 ────────────────────────────────────────────────────────────
  // auto：配了 MinerU Token 走 MinerU，否则走本地 Ollama；也可显式指定。
  ocrProvider: 'auto',
  // MinerU 在线解析（纯 HTTP，不包含任何离线 MinerU 实现）。Token 是密钥：
  // 只存在界面覆盖文件或环境变量里，settingsView/快照/日志都不回显明文。
  mineruApiToken: '',
  // Token 的保存时间（元数据，不由用户编辑）：MinerU Token 无法解析到期时按
  // 官方 90 天有效期从保存时间估算，界面据此提醒。
  mineruTokenSetAt: '',
  mineruBaseUrl: 'https://mineru.net',
  mineruModel: 'vlm',
  mineruLanguage: 'ch',
  // ocr-pages：只把缺文本层的页段交给 MinerU（省额度）；whole-document：整篇解析。
  mineruScope: 'ocr-pages',
  mineruMaxPagesPerRequest: 200,
  mineruDailyPageLimit: 2000,
  mineruPollIntervalMs: 3000,
  mineruRequestTimeoutMs: 600000,
  // 额度耗尽/Token 失效时弹气泡等待用户决定；超时按"否"处理（0 = 永久等待）。
  mineruDecisionTimeoutMs: 600000,
})

/** OCR 后端可选值。 */
export const OCR_PROVIDERS = Object.freeze(['auto', 'ollama', 'mineru'])
/** MinerU 模型版本可选值。 */
export const MINERU_MODELS = Object.freeze(['vlm', 'pipeline'])
/** MinerU 语言包可选值（与官方文档一致）。 */
export const MINERU_LANGUAGES = Object.freeze([
  'ch', 'ch_server', 'en', 'japan', 'korean', 'chinese_cht',
  'ta', 'te', 'ka', 'el', 'th', 'latin', 'arabic', 'cyrillic', 'east_slavic', 'devanagari',
])
/** MinerU 解析范围。 */
export const MINERU_SCOPES = Object.freeze(['ocr-pages', 'whole-document'])

/** 界面保存的覆盖文件：只存用户改过的键，放在运行期目录里（不进配置卡）。 */
export const SETTINGS_UI_FILE = 'settings-ui.json'
const LIBRARY_KEYS = new Set(Object.keys(LIBRARY_DEFAULTS))

/** 覆盖文件路径：`<libraryDir>/settings-ui.json`。 */
export function settingsOverridePath(libraryDir) {
  return join(String(libraryDir ?? ''), SETTINGS_UI_FILE)
}

/** 库的运行期目录：`<vault>/.dsh/runtime/library`（与 utils.pathsFor 的 LIBRARY 一致）。 */
export function libraryDirForVault(vaultPath) {
  return vaultPath ? join(String(vaultPath), '.dsh', 'runtime', 'library') : ''
}

/**
 * 读界面覆盖：文件缺失、JSON 损坏、不是对象、值不是已知设置项，一律忽略，绝不抛。
 * 返回的只是"被改过的键"，解析设置时再逐项做范围收敛/类型校验。
 */
export function readSettingsOverride(libraryDir) {
  const file = settingsOverridePath(libraryDir)
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (!LIBRARY_KEYS.has(key)) continue
      if (value === undefined || value === null) continue
      out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

/**
 * 合并写入界面覆盖（只存被改过的键，其余键保留）。
 * 临时文件 + rename 原子落盘，避免界面保存到一半被读到半个 JSON。
 */
export function writeSettingsOverride(libraryDir, patch) {
  const next = { ...readSettingsOverride(libraryDir) }
  const source = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
  for (const [key, value] of Object.entries(source)) {
    if (!LIBRARY_KEYS.has(key)) continue
    if (value === undefined || value === null) continue
    next[key] = value
  }
  mkdirSync(libraryDir, { recursive: true })
  const file = settingsOverridePath(libraryDir)
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
  return next
}

/**
 * 删除界面覆盖里的若干键（例如清除 MinerU Token）。
 * 文件不存在/损坏时当作没有可删的键，绝不抛。
 */
export function clearSettingsOverride(libraryDir, keys) {
  const list = Array.isArray(keys) ? keys : [keys]
  const next = { ...readSettingsOverride(libraryDir) }
  let changed = false
  for (const key of list) {
    if (!LIBRARY_KEYS.has(key)) continue
    if (Object.prototype.hasOwnProperty.call(next, key)) {
      delete next[key]
      changed = true
    }
  }
  if (!changed) return next
  mkdirSync(libraryDir, { recursive: true })
  const file = settingsOverridePath(libraryDir)
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
  return next
}

/** 内部描述符 → 标准 JSON Schema。Host 的配置投影读的就是 `toJSON()` 的结果。 */
function jsonSchemaOf(field) {
  const out = { type: field.type }
  const description = field.meta?.description
  if (description) out.description = description
  if (field.dict) {
    out.properties = Object.fromEntries(Object.entries(field.dict).map(([key, value]) => [key, jsonSchemaOf(value)]))
    out.additionalProperties = false
  }
  if (field.inner) out.items = jsonSchemaOf(field.inner)
  return out
}

function descriptor(field) {
  return {
    type: field.type,
    meta: { ...field.meta },
    ...(field.inner ? { inner: descriptor(field.inner) } : {}),
    ...(field.dict ? { dict: Object.fromEntries(Object.entries(field.dict).map(([key, value]) => [key, descriptor(value)])) } : {}),
    // 返回独立的 JSON Schema（type + properties），不返回内部描述符（dict/inner）：
    // Host 用它投影配置卡，给错形状这一行就显示 unsupported；独立副本也避免
    // Host 剥 volatile 元数据时改坏后续描述。
    toJSON() {
      return JSON.parse(JSON.stringify(jsonSchemaOf(field)))
    },
  }
}

/** 一个可编辑字段。`volatile` 表示它只是展示/取值用的元信息，不参与结构校验。 */
export function editable(type, description, inner) {
  return { type, meta: { volatile: true, description }, ...(inner ? { inner } : {}) }
}

/** 组装一个 Config 描述符 + Standard Schema 校验器。 */
export function settingsConfig(normalize, fields) {
  return Object.assign(descriptor({ type: 'object', dict: fields }), {
    '~standard': {
      version: 1,
      vendor: 'dsh-obsidian-knowledge-evo',
      validate(value) {
        try {
          return { value: normalize(value) }
        } catch (error) {
          return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
        }
      },
    },
  })
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 逐层取第一个非空字符串（显式配置 > 界面覆盖 > …）。 */
function pickText(values) {
  for (const value of values) {
    const trimmed = text(value)
    if (trimmed) return trimmed
  }
  return ''
}

/** 逐层取第一个通过范围/类型校验的整数；非法值退回下一层。 */
function pickInteger(values, fallback, min, max) {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue
    if (typeof value !== 'number' && typeof value !== 'string') continue
    const n = Number(value)
    if (Number.isInteger(n) && n >= min && n <= max) return n
  }
  return fallback
}

/** 逐层取第一个布尔值；非法值退回下一层。 */
function pickBoolean(values, fallback) {
  for (const value of values) {
    if (typeof value === 'boolean') return value
  }
  return fallback
}

/** 逐层取第一个落在枚举里的字符串；非法值退回下一层。 */
function pickEnum(values, allowed, fallback) {
  for (const value of values) {
    const trimmed = text(value)
    if (allowed.includes(trimmed)) return trimmed
  }
  return fallback
}

function configObject(value) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('config 必须是对象')
  return value
}

/**
 * 把插件配置卡的值规范化成运行时设置。
 *
 * 优先级：显式 config > `settings-ui.json` 界面覆盖 > 环境变量（`DSH_KNOWLEDGE_VAULT`）>
 * 自动发现 > 默认值。界面文件里的值同样走范围收敛/类型校验，非法值退回下一层，不抛。
 * 未填的地址交给自动发现；自动发现也失败时才留空，由 doctor 报出来。
 *
 * @param {object} raw 插件配置（platformConfig）
 * @param {{vaultPath?:string, zoteroDataDir?:string}} [env] 调用方/测试已知的地址，传入后不再重复探测
 */
export function resolveLibrarySettings(raw, env = {}) {
  return resolveLocalSettings(raw, env, true)
}

/**
 * 实际的分层解析。`withOverride` 为假时不读 settings-ui.json：
 * Config 规范化只在配置卡回显配置值，不该把界面覆盖写回配置文件。
 * @param {object} raw
 * @param {object} env
 * @param {boolean} withOverride
 */
function resolveLocalSettings(raw, env, withOverride) {
  const local = configObject(raw)
  const injectedVault = env.vaultPath === undefined ? null : String(env.vaultPath ?? '').trim()
  const injectedZotero = env.zoteroDataDir === undefined ? null : String(env.zoteroDataDir ?? '').trim()
  const processVault = text(process.env.DSH_KNOWLEDGE_VAULT)

  // 探测做惰性缓存：只有确实需要自动发现时才读 prefs.js / obsidian.json。
  let detectedVault = null
  const detectVaultOnce = () => (detectedVault ?? (detectedVault = detectObsidianVault()))
  let detectedZotero = null
  const detectZoteroOnce = () => (detectedZotero ?? (detectedZotero = detectZoteroDataDir()))

  const localVault = text(local.vaultPath)
  // 覆盖文件在 `<库根>/.dsh/runtime/library/`：先定库根再读；注入空串表示明确不探测。
  const overrideBase = localVault || injectedVault || processVault
    || (injectedVault === null && !processVault ? detectVaultOnce().vaultPath || '' : '')
  const override = withOverride && overrideBase ? readSettingsOverride(libraryDirForVault(overrideBase)) : {}
  const overrideVault = text(override.vaultPath)
  const overrideZotero = text(override.zoteroDataDir)

  let vaultPath = ''
  let vaultPathSource = 'none'
  if (localVault) {
    vaultPath = localVault
    vaultPathSource = 'config'
  } else if (overrideVault) {
    vaultPath = overrideVault
    vaultPathSource = 'settings-ui'
  } else if (injectedVault !== null) {
    vaultPath = injectedVault
    // 注入值来自调用方的自动发现结果，沿用旧的 'detected' 归因。
    vaultPathSource = injectedVault ? 'detected' : 'none'
  } else if (processVault) {
    vaultPath = processVault
    vaultPathSource = 'env'
  } else {
    const detected = detectVaultOnce()
    vaultPath = detected.vaultPath || ''
    vaultPathSource = detected.source || (vaultPath ? 'detected' : 'none')
  }

  let zoteroDataDir = ''
  let zoteroDataDirSource = 'none'
  const localZotero = text(local.zoteroDataDir)
  if (localZotero) {
    zoteroDataDir = localZotero
    zoteroDataDirSource = 'config'
  } else if (overrideZotero) {
    zoteroDataDir = overrideZotero
    zoteroDataDirSource = 'settings-ui'
  } else if (injectedZotero !== null) {
    zoteroDataDir = injectedZotero
    zoteroDataDirSource = injectedZotero ? 'detected' : 'none'
  } else {
    const detected = detectZoteroOnce()
    zoteroDataDir = detected.dataDir || ''
    zoteroDataDirSource = detected.source || (zoteroDataDir ? 'detected' : 'none')
  }

  return Object.freeze({
    zoteroDataDir,
    vaultPath,
    zoteroDataDirSource,
    vaultPathSource,
    ocrModel: pickText([local.ocrModel, override.ocrModel]) || LIBRARY_DEFAULTS.ocrModel,
    embedModel: pickText([local.embedModel, override.embedModel]) || LIBRARY_DEFAULTS.embedModel,
    ollamaBaseUrl: (pickText([local.ollamaBaseUrl, override.ollamaBaseUrl]) || LIBRARY_DEFAULTS.ollamaBaseUrl).replace(/\/+$/, ''),
    pythonExe: pickText([local.pythonExe, override.pythonExe]),
    layoutModelPath: pickText([local.layoutModelPath, override.layoutModelPath]),
    ocrDpi: pickInteger([local.ocrDpi, override.ocrDpi], LIBRARY_DEFAULTS.ocrDpi, 72, 400),
    ocrEnabled: pickBoolean([local.ocrEnabled, override.ocrEnabled], LIBRARY_DEFAULTS.ocrEnabled),
    ocrTimeoutMs: pickInteger([local.ocrTimeoutMs, override.ocrTimeoutMs], LIBRARY_DEFAULTS.ocrTimeoutMs, 0, 86400000),
    ocrStallTimeoutMs: pickInteger([local.ocrStallTimeoutMs, override.ocrStallTimeoutMs], LIBRARY_DEFAULTS.ocrStallTimeoutMs, 0, 86400000),
    figurePageFallback: pickBoolean([local.figurePageFallback, override.figurePageFallback], LIBRARY_DEFAULTS.figurePageFallback),
    figureCaptions: pickBoolean([local.figureCaptions, override.figureCaptions], LIBRARY_DEFAULTS.figureCaptions),
    chunkChars: pickInteger([local.chunkChars, override.chunkChars], LIBRARY_DEFAULTS.chunkChars, 300, 4000),
    embedBatch: pickInteger([local.embedBatch, override.embedBatch], LIBRARY_DEFAULTS.embedBatch, 1, 64),
    debounceMs: pickInteger([local.debounceMs, override.debounceMs], LIBRARY_DEFAULTS.debounceMs, 500, 600000),
    syncBib: pickBoolean([local.syncBib, override.syncBib], LIBRARY_DEFAULTS.syncBib),
    autoSyncOnStart: pickBoolean([local.autoSyncOnStart, override.autoSyncOnStart], LIBRARY_DEFAULTS.autoSyncOnStart),
    // OCR 后端：auto/ollama/mineru。Token 只从界面覆盖或环境变量读，卡片配置不回写密钥。
    ocrProvider: pickEnum([local.ocrProvider, override.ocrProvider], OCR_PROVIDERS, LIBRARY_DEFAULTS.ocrProvider),
    mineruApiToken: text(override.mineruApiToken) || text(process.env.MINERU_API_TOKEN),
    mineruTokenSetAt: text(override.mineruTokenSetAt),
    mineruBaseUrl: (pickText([local.mineruBaseUrl, override.mineruBaseUrl]) || LIBRARY_DEFAULTS.mineruBaseUrl).replace(/\/+$/, ''),
    mineruModel: pickEnum([local.mineruModel, override.mineruModel], MINERU_MODELS, LIBRARY_DEFAULTS.mineruModel),
    mineruLanguage: pickEnum([local.mineruLanguage, override.mineruLanguage], MINERU_LANGUAGES, LIBRARY_DEFAULTS.mineruLanguage),
    mineruScope: pickEnum([local.mineruScope, override.mineruScope], MINERU_SCOPES, LIBRARY_DEFAULTS.mineruScope),
    mineruMaxPagesPerRequest: pickInteger([local.mineruMaxPagesPerRequest, override.mineruMaxPagesPerRequest], LIBRARY_DEFAULTS.mineruMaxPagesPerRequest, 1, 600),
    mineruDailyPageLimit: pickInteger([local.mineruDailyPageLimit, override.mineruDailyPageLimit], LIBRARY_DEFAULTS.mineruDailyPageLimit, 1, 100000),
    mineruPollIntervalMs: pickInteger([local.mineruPollIntervalMs, override.mineruPollIntervalMs], LIBRARY_DEFAULTS.mineruPollIntervalMs, 500, 60000),
    mineruRequestTimeoutMs: pickInteger([local.mineruRequestTimeoutMs, override.mineruRequestTimeoutMs], LIBRARY_DEFAULTS.mineruRequestTimeoutMs, 10000, 3600000),
    mineruDecisionTimeoutMs: pickInteger([local.mineruDecisionTimeoutMs, override.mineruDecisionTimeoutMs], LIBRARY_DEFAULTS.mineruDecisionTimeoutMs, 0, 86400000),
  })
}

/** 向量索引根目录：库内 `04Embedded-vector/`（用户指定：向量文件放在知识库里）。 */
export function vectorBaseDir(settings) {
  if (!settings?.vaultPath) return ''
  return join(settings.vaultPath, VECTOR_DIR)
}

/** 布局模型权重的默认位置（DocLayout-YOLO 的缓存路径）。 */
export function defaultLayoutModelPath(home = process.env.USERPROFILE ?? '') {
  if (!home) return ''
  const path = join(home, '.cache', 'doclayout', 'doclayout_yolo_docstructbench_imgsz1024.pt')
  return existsSync(path) ? path : ''
}

/** 插件配置卡：用户在 DSH 设置里能改的字段。 */
export const Config = settingsConfig(
  raw => {
    const resolved = resolveLocalSettings(configObject(raw), {}, false)
    // 只返回可回写的规范值；自动发现的结果属于运行期事实，不进配置文件。
    return {
      zoteroDataDir: resolved.zoteroDataDir,
      vaultPath: resolved.vaultPath,
      ocrModel: resolved.ocrModel,
      embedModel: resolved.embedModel,
      ollamaBaseUrl: resolved.ollamaBaseUrl,
      pythonExe: resolved.pythonExe,
      layoutModelPath: resolved.layoutModelPath,
      ocrDpi: resolved.ocrDpi,
      ocrEnabled: resolved.ocrEnabled,
      ocrTimeoutMs: resolved.ocrTimeoutMs,
      ocrStallTimeoutMs: resolved.ocrStallTimeoutMs,
      figurePageFallback: resolved.figurePageFallback,
      figureCaptions: resolved.figureCaptions,
      chunkChars: resolved.chunkChars,
      embedBatch: resolved.embedBatch,
      debounceMs: resolved.debounceMs,
      syncBib: resolved.syncBib,
      autoSyncOnStart: resolved.autoSyncOnStart,
      ocrProvider: resolved.ocrProvider,
      mineruBaseUrl: resolved.mineruBaseUrl,
      mineruModel: resolved.mineruModel,
      mineruLanguage: resolved.mineruLanguage,
      mineruScope: resolved.mineruScope,
      mineruMaxPagesPerRequest: resolved.mineruMaxPagesPerRequest,
      mineruDailyPageLimit: resolved.mineruDailyPageLimit,
      mineruPollIntervalMs: resolved.mineruPollIntervalMs,
      mineruRequestTimeoutMs: resolved.mineruRequestTimeoutMs,
      mineruDecisionTimeoutMs: resolved.mineruDecisionTimeoutMs,
    }
  },
  {
    zoteroDataDir: editable('string', 'Zotero 数据目录（含 zotero.sqlite 与 storage 的那个文件夹）。留空则自动从 Zotero 的 prefs.js 读取 extensions.zotero.dataDir。'),
    vaultPath: editable('string', 'Obsidian 知识库根目录。留空则自动从 obsidian.json 里取当前打开的库。'),
    ocrModel: editable('string', 'OCR / 公式识别用的本地视觉模型（Ollama 模型名，需具备 vision 能力），例如 deepseek-ocr:latest。可用 lit_models 工具查看本机可用模型。'),
    embedModel: editable('string', '向量化用的嵌入模型（Ollama 模型名，需具备 embedding 能力），例如 bge-m3:latest。换模型会自动新建 04Embedded-vector/<模型>-<维度>/ 目录，旧索引保留可回退。'),
    ollamaBaseUrl: editable('string', '本地 Ollama 服务地址，默认 http://127.0.0.1:11434。'),
    pythonExe: editable('string', '带 pymupdf 与 numpy 的 python 解释器路径。留空则自动探测（conda 环境、PATH）。'),
    layoutModelPath: editable('string', 'DocLayout-YOLO 版面检测权重（.pt）路径。留空则用 ~/.cache/doclayout/ 下的默认权重。'),
    ocrDpi: editable('number', 'OCR 时页面渲染的 DPI，72～400，默认 150。越低越快，越低也越容易丢小字号。'),
    ocrEnabled: editable('boolean', '是否为无文本层的页启用本地 OCR。关闭时只索引文本层，缺文本的页会在 docs.jsonl 里留下 needsOcr 计数，之后可只补这部分。'),
    ocrTimeoutMs: editable('number', '单页 OCR 的超时毫秒数，默认 600000（10 分钟）。0 表示单页不设限；卡死由 ocrStallTimeoutMs 的停滞看门狗兜底。'),
    ocrStallTimeoutMs: editable('number', '停滞看门狗毫秒数，默认 300000（5 分钟）：OCR 子进程这么久没有任何输出就杀掉本次运行、继续下一篇，而不是让整条队列沉默。'),
    figurePageFallback: editable('boolean', '抽图时给“没有内嵌图片”的页兜底渲染整页 PNG（默认关）。扫描版 PDF 打开后等于每页存一张图，镜像会慢很多、图库会涨到 GB 级；只有确实需要整页图时才开。'),
    figureCaptions: editable('boolean', '抽图时用 pymupdf.layout 版面模型识别图注（默认关）。CPU 上约 1 秒/页，300 页的 PDF 会多花几分钟；关掉只抽图片、不写图注。'),
    chunkChars: editable('number', '分块目标字符数，300～4000，默认 900。改动后需要重建索引。'),
    embedBatch: editable('number', '嵌入请求的批量大小，默认 8。机器快、显存够可以调大。'),
    debounceMs: editable('number', 'Zotero 库文件变动后的防抖毫秒数，默认 5000。拖一次新文献通常只算一次变更。'),
    syncBib: editable('boolean', '同步时把 Zotero 全库导出成 03Reference/library.bib（BibTeX，citekey 与笔记一致，默认开）。关掉后 bib 保持现状；其它 *.bib 文件不会被碰。'),
    autoSyncOnStart: editable('boolean', '启动 DSH 时自动补跑一次增量同步（默认关）。关闭时只在 Zotero 文件事件触发或点「开始/继续任务」时才跑，避免一打开就自动开任务。'),
    ocrProvider: editable('string', 'OCR 后端：auto（有 MinerU Token 用 MinerU，否则 Ollama）/ ollama / mineru。MinerU Token 在插件界面的「Obsidian 文献库参数」里填写，不写进这里。'),
    mineruBaseUrl: editable('string', 'MinerU 在线 API 地址，默认 https://mineru.net。纯在线调用，本插件不包含任何离线 MinerU 实现。'),
    mineruModel: editable('string', 'MinerU 模型：vlm（推荐，公式表格更准）或 pipeline。'),
    mineruLanguage: editable('string', 'MinerU 文档语言包，默认 ch（中英）。'),
    mineruScope: editable('string', 'MinerU 解析范围：ocr-pages（只解析缺文本层的页段，省额度）或 whole-document（整篇）。'),
    mineruMaxPagesPerRequest: editable('number', 'MinerU 单次请求页数上限，默认 200，最大 600；超过自动拆段。'),
    mineruDailyPageLimit: editable('number', 'MinerU 每日页数额度（官方免费 2000 页/天），到限先弹确认气泡，不会硬冲低优先级额度。'),
    mineruPollIntervalMs: editable('number', 'MinerU 任务轮询间隔毫秒，默认 3000。'),
    mineruRequestTimeoutMs: editable('number', 'MinerU 单次任务等待超时毫秒，默认 600000。'),
    mineruDecisionTimeoutMs: editable('number', '额度/Token 确认气泡的等待毫秒，默认 600000；0 表示永久等待，超时按“否”停止并暂停同步。'),
  },
)
