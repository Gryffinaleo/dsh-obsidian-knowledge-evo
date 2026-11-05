#!/usr/bin/env node
/**
 * Zotero 服务诊断（纯命令行，不需要运行中的 host，不依赖 GUI）。
 *
 * 数据来源：host 侧 `src/library/ui.ts` 的 `probeZotero` 每次真正探测后落盘的
 * `<vault>/.dsh/runtime/library/zotero-diag.json`。命令行走不进运行中的 host，
 * 所以只能读这份快照——它带着原始回包片段（sample），足以判断"形状/权限/超时"。
 *
 * 用法：
 *   ELECTRON_RUN_AS_NODE=1 "<Electron>" scripts/diagnose-zotero.mjs
 *   ELECTRON_RUN_AS_NODE=1 "<Electron>" scripts/diagnose-zotero.mjs --json <path>
 *   ELECTRON_RUN_AS_NODE=1 "<Electron>" scripts/diagnose-zotero.mjs --vault E:/Obsidian-Database
 *
 * 退出码：0 = 读到并分析了诊断文件；2 = 文件缺失或损坏（说明 host 还没落盘过）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..')
// 插件位于 <vault>/.dsh/plugins/dsh-obsidian-knowledge-evo：往上三层就是 vault。
const DEFAULT_VAULT = resolve(REPO_ROOT, '..', '..', '..')

/** 常见错误码 → 人话排查建议。 */
const CODE_HINTS = {
  ZOTERO_NOT_RUNNING: 'Zotero 没在运行或本地 API 端口不可达：启动 Zotero，并在 设置 → 高级 勾选「允许其他应用与 Zotero 通信」。',
  ZOTERO_API_DISABLED: 'Zotero 在运行但本地 API 被关：设置 → 高级 勾选「允许其他应用与 Zotero 通信」后重试。',
  ZOTERO_PROVIDER_UNAVAILABLE: 'dsh-zotero 的 provider 尚未注册：确认插件管理器里 dsh-zotero 主行已启用，改完重启 DSH。',
  ZOTERO_CAPABILITY_UNAVAILABLE: '当前 provider 不支持 search：该条目读取能力未装配，检查 dsh-zotero 的 zotero 行配置。',
  ZOTERO_INVALID_ARGUMENT: '请求参数被拒：看 sample 里的字段名，常见是 sort/scope/limit 不被本地 API 接受。',
  ZOTERO_TIMEOUT: '读取超时：Zotero 忙或库太大，稍后重试；若一直超时看 Zotero 是否卡死。',
  ZOTERO_UNEXPECTED: '响应形状不符合预期：回包可能被包成 {ok,value} 信封或字段改名，需要修适配层。',
  ZOTERO_RESPONSE_TOO_LARGE: '响应超过大小上限：调大 dsh-zotero 的 maxResponseBytes，或缩小探测 limit。',
}

function parseArgs(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json' || arg === '--diag') {
      out.json = argv[index + 1]
      index += 1
    } else if (arg === '--vault') {
      out.vault = argv[index + 1]
      index += 1
    } else if (arg === '--help' || arg === '-h') {
      out.help = true
    } else if (!arg.startsWith('-')) {
      out.json = arg
    }
  }
  return out
}

function usage() {
  console.log([
    'Zotero 服务诊断（读取 host 落盘的探测快照）',
    '',
    '用法：',
    '  diagnose-zotero.mjs [--json <zotero-diag.json>] [--vault <库根>]',
    '',
    '默认路径：<vault>/.dsh/runtime/library/zotero-diag.json',
    'vault 取值顺序：--vault > 环境变量 DSH_KNOWLEDGE_VAULT > 插件目录推断值',
  ].join('\n'))
}

function resolveDiagPath(args) {
  if (args.json) return resolve(args.json)
  const vault = args.vault || process.env.DSH_KNOWLEDGE_VAULT || DEFAULT_VAULT
  return join(resolve(vault), '.dsh', 'runtime', 'library', 'zotero-diag.json')
}

function textOf(value) {
  return value === undefined || value === null ? '' : String(value)
}

function numberOrNull(value) {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/** 把落盘 JSON 收敛成可打印的形状；不认识的值标成 unknown 而不是猜。 */
function normalizeDiag(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const probe = source.probe && typeof source.probe === 'object' ? source.probe : {}
  return {
    service: source.service === 'ok' || source.service === 'missing' ? source.service : 'unknown',
    checkedAt: textOf(source.checkedAt),
    wroteAt: textOf(source.wroteAt),
    total: numberOrNull(probe.total),
    items: numberOrNull(probe.items),
    ms: numberOrNull(probe.ms),
    error: textOf(probe.error),
    errorCode: textOf(probe.errorCode),
    sample: textOf(probe.sample),
  }
}

/** 基于诊断事实给出下一步建议（按优先级排列，宁多勿漏）。 */
function suggestionsOf(diag) {
  const rows = []
  if (diag.service === 'missing') {
    rows.push('host 拿不到 ctx.zoteroLibrary：打开插件管理器 → dsh-zotero → 检查 library 组件是否启用；改完需要重启 DSH。')
    rows.push('如果 dsh-zotero 的 library 行已启用仍 missing，看 DSH 启动日志里 dsh-zotero 的加载错误。')
    return rows
  }
  if (diag.service === 'unknown') {
    rows.push('诊断文件里的 service 不是 ok/missing：确认它确由本插件的 probeZotero 生成。')
  }
  if (diag.errorCode) {
    rows.push('按错误码排查：' + (CODE_HINTS[diag.errorCode] || ('未收录的 code ' + diag.errorCode + '，去 dsh-zotero 的 errors.js 查含义。')))
  } else if (diag.error) {
    rows.push('探测抛错但没有 code：看 sample；sample 为空多半是同步抛错/超时被中止，检查 Zotero 是否在跑。')
  }
  if (diag.service === 'ok' && !diag.error && diag.total === 0) {
    rows.push('服务可用但 total=0：先确认 Zotero 本地 API 真能返回条目；若 storage/ 里有文献而 total=0，检查 dsh-zotero 的 library 行配置与 provider 版本。')
  }
  if (diag.service === 'ok' && !diag.error && diag.total !== null && diag.total > 0 && diag.items === 0) {
    rows.push('total>0 但 items=0：同步适配层（src/library/zotero.ts 的 listItems）形状不对——看 sample 是不是被包成了 {ok:true,value} 或 limit 被算成 NaN。')
  }
  if (diag.service === 'ok' && !diag.error && diag.total !== null && diag.total > 0 && diag.items !== null && diag.items > 0) {
    rows.push('探测能取到条目：服务本身没问题。若镜像仍 0 篇，看 library-state.json 的 lastActionResult.error 与 DSH 日志。')
  }
  if (diag.items !== null && diag.total !== null && diag.service === 'ok' && diag.items > diag.total) {
    rows.push('items > total：分页/去重有问题，检查 listItems 的 offset/nextOffset 处理。')
  }
  if (rows.length === 0) rows.push('没有发现异常；如镜像仍不动，打开右侧栏文献面板触发一次 state 后再跑本脚本。')
  return rows
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    usage()
    return 0
  }
  const file = resolveDiagPath(args)
  console.log('=== Zotero 服务诊断 ===')
  console.log('诊断文件: ' + file)

  if (!existsSync(file)) {
    console.log('')
    console.log('✗ 文件不存在：host 还没探测过，或落盘逻辑没跑起来。')
    console.log('  - host 侧每次 state 轮询（面板可见时每 3 秒）都会探测并落盘；')
    console.log('  - 打开右侧栏「文献库」面板触发一次 state，或重启 DSH 后再跑本脚本。')
    return 2
  }

  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    console.log('')
    console.log('✗ 诊断文件不是合法 JSON：' + textOf(error && error.message))
    console.log('  可能是 host 正在写入；稍后重试。若持续出现，检查磁盘权限。')
    return 2
  }

  const diag = normalizeDiag(raw)
  const serviceText = diag.service === 'missing' ? '未就绪（service=missing）'
    : diag.service !== 'ok' ? '未知（service=' + diag.service + '）'
      : diag.error ? '可调用但探测失败（service=ok）'
        : '正常（service=ok）'
  console.log('服务状态: ' + serviceText)
  if (diag.checkedAt) console.log('探测时间: ' + diag.checkedAt + (diag.wroteAt ? '（落盘 ' + diag.wroteAt + '）' : ''))
  console.log('探测结果: total=' + (diag.total === null ? '—' : diag.total)
    + ' items=' + (diag.items === null ? '—' : diag.items)
    + ' 耗时=' + (diag.ms === null ? '—' : diag.ms + ' ms'))
  if (diag.error) console.log('error: ' + diag.error)
  if (diag.errorCode) console.log('error.code: ' + diag.errorCode)
  console.log('')
  console.log('原始返回片段（前 300 字符）：')
  console.log(diag.sample ? '  ' + diag.sample.replace(/\n/g, '\n  ') : '  （空：探测在拿到回包前就失败/超时了）')
  console.log('')
  console.log('--- 结论 / 下一步 ---')
  for (const row of suggestionsOf(diag)) console.log('- ' + row)
  return 0
}

process.exitCode = main()
