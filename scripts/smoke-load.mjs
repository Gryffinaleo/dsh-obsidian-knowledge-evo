/**
 * 用假的 ctx 跑一遍 apply()，验证插件能被 Cordis 加载：
 *  - 模块 import 不报错，`Config` 导出存在且可被 JSON 序列化；
 *  - discoverVault 能认出真实知识库；
 *  - 文献子系统的工具/命令注册被调用（用桩计数），文件事件监听不抛异常。
 *
 * 只读真实库结构，不写任何文件，不连 Ollama，不动 Zotero。
 */
import { apply, Config, name, inject } from '../dist/index.js'
import { resolveLibrarySettings } from '../dist/library/settings.js'

const VAULT = process.env.SMOKE_VAULT || 'E:/Obsidian-Database'
const registered = { tools: [], commands: [] }
const effects = []

const ctx = {
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  tools: {
    register(definition) {
      registered.tools.push(definition.name)
      return () => {}
    },
    restrict() {
      return () => {}
    },
  },
  workspaceRegistry: {
    list() {
      return [{ path: VAULT }]
    },
  },
  get(key) {
    if (key === 'commands') {
      return {
        register(definition) {
          registered.commands.push('/' + definition.name)
          return () => {}
        },
      }
    }
    // zoteroLibrary 故意不给：验证"没有 library 组件也能加载"。
    return undefined
  },
  effect(factory) {
    const disposer = typeof factory === 'function' ? factory() : undefined
    effects.push(disposer)
    return () => {}
  },
  on() {
    return () => {}
  },
  emit() {},
  plugin() {
    return () => {}
  },
}

const settings = resolveLibrarySettings({}, { vaultPath: VAULT })

const problems = []
if (name !== 'dsh-obsidian-knowledge-evo') problems.push('name 不对：' + name)
if (!Array.isArray(inject)) problems.push('inject 不是数组')
if (!Config || !Config['~standard']) problems.push('Config 缺失或没有 ~standard')
else {
  let plain
  try {
    plain = JSON.parse(JSON.stringify(Config))
  } catch (error) {
    problems.push('Config 不能序列化：' + String(error?.message || error))
  }
  if (plain && plain.dict && !plain.dict.ocrModel) problems.push('Config 缺 ocrModel 字段')
  if (plain && plain.dict && !plain.dict.embedModel) problems.push('Config 缺 embedModel 字段')
}

let cleanup
try {
  cleanup = apply(ctx, { ocrModel: settings.ocrModel, embedModel: settings.embedModel, debounceMs: 5000, autoSyncOnStart: false })
} catch (error) {
  problems.push('apply 抛出异常：' + (error?.stack || error?.message || error))
}

const litTools = registered.tools.filter(item => item.startsWith('lit_'))
if (litTools.length < 8) problems.push('lit_* 工具注册不全：' + JSON.stringify(registered.tools))
if (!registered.commands.includes('/lit')) problems.push('/lit 命令未注册：' + JSON.stringify(registered.commands))

try {
  if (typeof cleanup === 'function') cleanup()
} catch (error) {
  problems.push('cleanup 抛出异常：' + String(error?.message || error))
}

console.log(JSON.stringify({
  ok: problems.length === 0,
  problems,
  tools: registered.tools.sort(),
  commands: registered.commands,
  configFields: Config?.dict ? Object.keys(Config.dict) : [],
}, null, 2))
process.exit(problems.length === 0 ? 0 : 1)
