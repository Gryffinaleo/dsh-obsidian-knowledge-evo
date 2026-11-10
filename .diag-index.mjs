import { buildIndex, discoverStorageDocs, ensureRuntime, runtimePaths } from './dist/library/pipeline.js'
import { resolveLibrarySettings } from './dist/library/settings.js'
const vault = 'E:/Obsidian-Database'
const zotero = 'E:/Zotero-Database/Papers'
const settings = resolveLibrarySettings({ vaultPath: vault, zoteroDataDir: zotero })
const baseDir = vault + '/04Embedded-vector'
const runtime = {
  library: vault + '/.dsh/runtime/library',
  pages: vault + '/.dsh/runtime/library/pages',
  ocr: vault + '/.dsh/runtime/library/ocr',
  tmp: vault + '/.dsh/runtime/library/tmp',
  logs: vault + '/.dsh/runtime/library/logs',
}
ensureRuntime(runtime)
const only = process.argv[2] || 'JATBDLHL'
const docs = discoverStorageDocs(zotero + '/storage').filter(d => d.docId === only)
console.log('docs to index:', docs.map(d => [d.docId, d.pdfStem]))
const summary = await buildIndex({
  docs,
  settings,
  runtime,
  baseDir,
  pythonExe: 'D:/miniconda3/envs/agent-env/python.exe',
  force: false,
  onProgress: event => { if (event && event.phase && event.phase !== 'extract:page') console.log('prog', event.phase, event.docId || '', event.chunksDone || '') },
})
console.log('SUMMARY', JSON.stringify({ ok: summary.ok, processed: summary.processed, failed: summary.failed, chunks: summary.chunks, errors: summary.errors }, null, 2))
