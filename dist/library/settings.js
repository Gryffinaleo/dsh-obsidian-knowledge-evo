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
import { existsSync } from 'node:fs'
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
  ocrTimeoutMs: 0,
  chunkChars: 900,
  embedBatch: 8,
  debounceMs: 5000,
  autoSyncOnStart: true,
})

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

function integer(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) return fallback
  return n
}

function boolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function configObject(value) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('config 必须是对象')
  return value
}

/**
 * 把插件配置卡的值规范化成运行时设置。
 * 未填的地址交给自动发现；自动发现也失败时才留空，由 doctor 报出来。
 */
export function resolveLibrarySettings(raw, env = {}) {
  const local = configObject(raw)
  const zoteroDetected = env.zoteroDataDir === undefined ? detectZoteroDataDir() : { dataDir: env.zoteroDataDir }
  const vaultDetected = env.vaultPath === undefined ? detectObsidianVault() : { vaultPath: env.vaultPath }
  const zoteroDataDir = text(local.zoteroDataDir) || zoteroDetected.dataDir || ''
  const vaultPath = text(local.vaultPath) || vaultDetected.vaultPath || ''
  return Object.freeze({
    zoteroDataDir,
    vaultPath,
    zoteroDataDirSource: text(local.zoteroDataDir) ? 'config' : zoteroDetected.source || (zoteroDataDir ? 'detected' : 'none'),
    vaultPathSource: text(local.vaultPath) ? 'config' : vaultDetected.source || (vaultPath ? 'detected' : 'none'),
    ocrModel: text(local.ocrModel) || LIBRARY_DEFAULTS.ocrModel,
    embedModel: text(local.embedModel) || LIBRARY_DEFAULTS.embedModel,
    ollamaBaseUrl: (text(local.ollamaBaseUrl) || LIBRARY_DEFAULTS.ollamaBaseUrl).replace(/\/+$/, ''),
    pythonExe: text(local.pythonExe),
    layoutModelPath: text(local.layoutModelPath),
    ocrDpi: integer(local.ocrDpi, LIBRARY_DEFAULTS.ocrDpi, 72, 400),
    ocrEnabled: boolean(local.ocrEnabled, LIBRARY_DEFAULTS.ocrEnabled),
    ocrTimeoutMs: integer(local.ocrTimeoutMs, LIBRARY_DEFAULTS.ocrTimeoutMs, 0, 86400000),
    chunkChars: integer(local.chunkChars, LIBRARY_DEFAULTS.chunkChars, 300, 4000),
    embedBatch: integer(local.embedBatch, LIBRARY_DEFAULTS.embedBatch, 1, 64),
    debounceMs: integer(local.debounceMs, LIBRARY_DEFAULTS.debounceMs, 500, 600000),
    autoSyncOnStart: boolean(local.autoSyncOnStart, LIBRARY_DEFAULTS.autoSyncOnStart),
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
    const resolved = resolveLibrarySettings(configObject(raw))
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
      chunkChars: resolved.chunkChars,
      embedBatch: resolved.embedBatch,
      debounceMs: resolved.debounceMs,
      autoSyncOnStart: resolved.autoSyncOnStart,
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
    ocrTimeoutMs: editable('number', '单篇文献 OCR 的超时毫秒数，0 表示不限制。'),
    chunkChars: editable('number', '分块目标字符数，300～4000，默认 900。改动后需要重建索引。'),
    embedBatch: editable('number', '嵌入请求的批量大小，默认 8。机器快、显存够可以调大。'),
    debounceMs: editable('number', 'Zotero 库文件变动后的防抖毫秒数，默认 5000。拖一次新文献通常只算一次变更。'),
    autoSyncOnStart: editable('boolean', '插件加载时补跑一次增量同步（之后完全由 Zotero 文件事件触发，不设定时器）。'),
  },
)
