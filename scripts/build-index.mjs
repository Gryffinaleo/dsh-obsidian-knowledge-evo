#!/usr/bin/env node
/**
 * 无界面（headless）重建向量索引。
 *
 * 插件正常运行时由事件触发增量同步；但首次建库、换嵌入模型、或者想在没有 GUI
 * 的机器上重建，就需要这个脚本。它只做三件事：
 *   1. 自动发现 Zotero 数据目录与 Obsidian 库；
 *   2. 直接从 `storage/<附件键>/` 目录里挑出每篇文献的主 PDF（用 Attanger 改名规则，
 *      不读 zotero.sqlite —— 数据库只通过插件服务访问，这里只碰文件系统）；
 *   3. 转调 dist/library/pipeline.js 的 buildIndex。
 *
 * 用法：
 *   node scripts/build-index.mjs [--limit N] [--only KEY] [--force]
 *        [--model bge-m3:latest] [--no-ocr] [--vault PATH] [--zotero PATH]
 *        [--python PATH] [--base-dir PATH] [--dry-run]
 */
import { existsSync, mkdirSync, readdirSync, statSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { detectZoteroDataDir, detectObsidianVault, zoteroPaths, VECTOR_DIR } from '../dist/library/detect.js'
import { acquireLock, releaseLock } from '../dist/library/lock.js'
import { buildIndex, ensureRuntime, runtimePaths, resolvePython, listModels, CHUNKER_VERSION, discoverStorageDocs } from '../dist/library/pipeline.js'
import { appendProgressLog } from '../dist/library/progress.js'
import { readDocs, listIndexes } from '../dist/library/index-store.js'

function parseArgs(argv) {
  const opts = { limit: 0, only: '', force: false, model: '', noOcr: false, dryRun: false, vault: '', zotero: '', python: '', baseDir: '', concurrency: 1, ocrPending: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => argv[++i]
    if (arg === '--limit') opts.limit = Number(next()) || 0
    else if (arg === '--only') opts.only = String(next() || '')
    else if (arg === '--ocr-pending') opts.ocrPending = true
    else if (arg === '--force') opts.force = true
    else if (arg === '--model') opts.model = String(next() || '')
    else if (arg === '--no-ocr') opts.noOcr = true
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--vault') opts.vault = String(next() || '')
    else if (arg === '--zotero') opts.zotero = String(next() || '')
    else if (arg === '--python') opts.python = String(next() || '')
    else if (arg === '--base-dir') opts.baseDir = String(next() || '')
    else if (arg === '--help' || arg === '-h') opts.help = true
    else throw new Error('未知参数：' + arg)
  }
  return opts
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log('用法见文件头注释')
    return 0
  }
  const zotero = opts.zotero || detectZoteroDataDir().dataDir
  const vault = opts.vault || detectObsidianVault().vaultPath
  if (!zotero) throw new Error('未能发现 Zotero 数据目录，请用 --zotero 指定')
  if (!vault) throw new Error('未能发现 Obsidian 库，请用 --vault 指定')
  const paths = zoteroPaths(zotero)
  const baseDir = opts.baseDir || join(vault, VECTOR_DIR)

  const settings = { ollamaBaseUrl: process.env.DSH_OLLAMA_BASE_URL || 'http://127.0.0.1:11434', ocrModel: 'deepseek-ocr:latest', embedModel: opts.model || 'bge-m3:latest', ocrDpi: 150, ocrEnabled: !opts.noOcr, chunkChars: 900, embedBatch: 8, ocrTimeoutMs: 600000, ocrStallTimeoutMs: 300000, pythonExe: opts.python }
  const runtime = ensureRuntime(runtimePaths({ LIBRARY: join(vault, '.dsh', 'runtime', 'library'), VAULT: vault, LIBRARY_LOGS: join(vault, '.dsh', 'runtime', 'library', 'logs') }))
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const logFile = join(runtime.logs, 'index-build-' + stamp + '.log')
  const log = line => {
    const text = '[' + new Date().toISOString().slice(11, 19) + '] ' + line
    console.log(text)
    try {
      appendFileSync(logFile, text + '\n', 'utf8')
    } catch {
      // 日志写不进去不该中断建库
    }
  }

  log('库=' + vault)
  log('Zotero=' + paths.dataDir)
  log('索引目录=' + baseDir)
  log('模型=' + settings.embedModel + ' | OCR=' + (settings.ocrEnabled ? settings.ocrModel : '关闭') + ' | 分块器=v' + CHUNKER_VERSION)
  if (paths.sqliteExists === false) log('警告：zotero.sqlite 不存在，数据目录可能不对')
  if (paths.storageExists === false) throw new Error('storage 目录不存在：' + paths.storage)

  const all = discoverStorageDocs(paths.storage)
  let docs = all
  if (opts.only) {
    const keys = new Set(opts.only.split(',').map(item => item.trim()).filter(Boolean))
    docs = docs.filter(doc => keys.has(doc.docId))
  }
  if (opts.ocrPending) {
    // 上一遍用 `--no-ocr` 跑过时，docs.jsonl 里留下了每篇的 needsOcr 页数：
    // 只补那些真的缺文本的文献，文本层完好的不再重复提取与重建向量。
    const recorded = new Map(readDocs(baseDir).map(item => [item.docId, item]))
    docs = docs.filter(doc => Number(recorded.get(doc.docId)?.needsOcr) > 0)
  }
  log('发现 ' + all.length + ' 篇文献，本次候选 ' + docs.length + ' 篇'
    + (opts.limit > 0 ? '（本轮最多处理 ' + opts.limit + ' 篇，按待办优先顺序）' : '')
    + '；已有索引条目 ' + readDocs(baseDir).length + ' 个')
  if (opts.dryRun) {
    for (const doc of docs.slice(0, 5)) log('  ' + doc.docId + '  ' + doc.pdfPath)
    log('已有索引：' + JSON.stringify(listIndexes(baseDir).map(item => ({ name: item.name, count: item.count }))))
    return 0
  }
  if (!docs.length) return 0

  // 跨进程锁：面板里的插件可能正在跑同一个索引，两个进程同时 OCR 只会互相拖慢。
  const lock = acquireLock(runtime.library)
  if (!lock.ok) {
    log('已有任务在跑：' + lock.error)
    return 1
  }
  try {
    try {
      const ps = await listModels(settings)
      log('Ollama 可用：嵌入模型 ' + (ps.embedding.map(item => item.name).join(', ') || '无') + '；视觉模型 ' + (ps.vision.map(item => item.name).join(', ') || '无'))
      if (!ps.embedding.some(item => item.name === settings.embedModel)) log('警告：' + settings.embedModel + ' 不在 Ollama 模型列表里')
    } catch (error) {
      log('警告：查不到 Ollama 模型列表（' + String(error?.message || error) + '），继续尝试')
    }
    const pythonExe = await resolvePython(settings)
    settings.pythonExe = pythonExe
    log('python=' + pythonExe)

    let lastLog = 0
    let docOcrTotal = 0
    const result = await buildIndex({
      docs,
      settings,
      runtime,
      baseDir,
      pythonExe,
      force: opts.force,
      limit: opts.limit,
      onProgress: event => {
        if (event.phase === 'start') {
          const now = Date.now()
          if (now - lastLog > 2000 || event.index === 1) {
            lastLog = now
            log('(' + event.index + '/' + event.total + ') ' + event.docId + ' ' + String(event.title || '').slice(0, 60))
          }
          appendProgressLog(runtime.library, '(' + event.index + '/' + event.total + ') ' + event.docId + ' ' + String(event.title || ''))
        } else if (event.phase === 'extract:doc') {
          docOcrTotal = Number(event.ocrTotal) || 0
          log('  ' + event.docId + ' 共 ' + event.pages + ' 页，其中需 OCR ' + docOcrTotal + ' 页')
          appendProgressLog(runtime.library, event.docId + ' 共 ' + event.pages + ' 页，需 OCR ' + docOcrTotal + ' 页')
        } else if (event.phase === 'extract:page') {
          // 每页一行会很长；OCR 页全记（用户就是要看进行到哪一页），文本页每 50 页记一次。
          if (event.ocr === true || Number(event.page) % 50 === 0 || event.page === event.pages) {
            log('  ' + event.docId + ' 第 ' + event.page + '/' + event.pages + ' 页'
              + (event.ocr ? ' OCR' : ' 文本') + (event.cached ? '（缓存）' : '')
              + (Number(event.elapsed) > 0 ? ' ' + event.elapsed + 's' : '')
              + ' · 本篇 OCR ' + (Number(event.ocrDone) || 0) + (docOcrTotal ? '/' + docOcrTotal : ''))
          }
          // 进度日志只记 OCR 页与每篇最后一页，避免 1000 页文本把日志刷满。
          if (event.ocr === true || event.page === event.pages) {
            appendProgressLog(runtime.library, event.docId + ' 第 ' + event.page + '/' + event.pages + ' 页'
              + (event.cached ? '（缓存命中）' : '') + (Number(event.elapsed) > 0 ? ' ' + event.elapsed + 's' : ''))
          }
        } else if (event.phase === 'embed:chunk') {
          // 嵌入阶段动辄十几分钟，没有进度会让人以为又卡住了。
          if (Number(event.chunksDone) % 100 === 0 || event.chunksDone === event.chunksTotal) {
            log('  向量化 ' + event.chunksDone + '/' + event.chunksTotal + ' 块')
          }
        } else if (event.phase === 'error') {
          log('  失败 ' + event.docId + '：' + event.error)
        } else if (event.phase === 'skip' && event.index % 50 === 0) {
          log('  已跳过 ' + event.index + '/' + event.total + '（无变化）')
        }
      },
    })
    log('完成：处理 ' + result.processed + '，跳过 ' + result.skipped + '，失败 ' + result.failed
      + '，分块 ' + result.chunks + '，页面 ' + result.pages + '（其中 OCR ' + result.ocrPages + '），耗时 ' + result.seconds + ' 秒')
    if (result.errors.length) {
      log('失败明细：')
      for (const error of result.errors.slice(0, 20)) log('  ' + error.docId + ' ' + error.error)
    }
    const indexes = listIndexes(baseDir)
    log('索引现状：' + JSON.stringify(indexes.map(item => ({ name: item.name, count: item.count, MB: Math.round(item.bytes / 1048576) }))))
    return result.failed > 0 ? 1 : 0
  } finally {
    releaseLock(runtime.library)
  }
}

main().then(code => process.exit(code)).catch(error => {
  console.error('[build-index] 失败：' + (error?.stack || error?.message || error))
  process.exit(1)
})
