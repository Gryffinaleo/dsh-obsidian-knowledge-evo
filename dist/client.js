/* Obsidian Knowledge Evolution — browser half.
 *
 * Loader format (NOT an ES module): the DSH client loader evaluates this file
 * with a `require` shim and installs the returned `{ inject, apply }` surface.
 *
 * Two surfaces:
 *   1. `LibraryPanel`  — right-sidebar tab (betterSidebar), polls `state`.
 *   2. `SettingsPage`  — plugin settings page (slots: plugins.bundle.config).
 *
 * The only host contract is docs/ui-contract.md: POST routes under
 * `api/obsidian-knowledge-evo/`, envelope `{ ok, value }` / `{ ok, error }`.
 */
(function () {
  if (typeof window === 'undefined' || !window.__ModuleLoader__) return

  window.__ModuleLoader__.load({
    id: 'dsh-obsidian-knowledge-evo',
    factory: function (require) {
      var React = require('react')
      var h = React.createElement
      var useState = React.useState
      var useEffect = React.useEffect
      var useRef = React.useRef

      var NS = 'obsidian-knowledge-evo'
      var ROUTE = 'api/obsidian-knowledge-evo/'
      var TAB_ID = 'obsidian-knowledge-evo:library'
      var POLL_MS = 3000

      // The locale service is late-mounted relative to some renders; keep the
      // last one seen at apply time so components can bind without props.t.
      var localeSvc = null

      var DICT = {
        zh: {
          'panel.title': '文献库',
          'panel.description': '索引进度、OCR 队列与同步状态；可暂停或恢复自动更新。',
          'status.running': '运行中',
          'status.paused': '已暂停',
          'status.idle': '空闲',
          'loading': '正在读取状态…',
          'error.load': '读取状态失败：{msg}',
          'error.retry': '重试',
          'kpi.docs': '已索引文献',
          'kpi.pages': '页数',
          'kpi.chunks': '向量块',
          'kpi.size': '索引体积',
          'kpi.pendingDocs': '待 OCR 文献',
          'ocr.title': 'OCR 进度',
          'ocr.pending': '待处理页',
          'ocr.done': '已完成页',
          'ocr.rate': '速率',
          'ocr.eta': '预计剩余',
          'ocr.unknown': '未知',
          'ocr.notRunning': 'OCR 未在运行 —— 点『立即建索引（补 OCR）』拉起',
          'ocr.live': '最近推进 {time} · 约 {rate} 页/小时',
          'ocr.liveUnknown': '最近推进 {time} · 速率未知',
          'progress.title': '当前文献',
          'progress.now': '正在处理',
          'progress.last': '上次停在',
          'progress.stale': '上次运行被中断',
          'progress.none': '还没有运行过索引',
          'progress.queue': '第 {i}/{n} 篇',
          'progress.page': '第 {p}/{n} 页',
          'progress.ocrDone': '本篇 OCR {done}/{total}',
          'progress.embedChunks': '向量化 {done}/{total} 块',
          'progress.cached': '缓存命中',
          'progress.failed': '本篇 OCR 失败 {n} 页，下一轮重试',
          'progress.pageSeconds': '{s}s/页',
          'phase.start': '开始',
          'phase.fingerprint': '计算指纹',
          'phase.extract': '扫描页面',
          'phase.extract:doc': '扫描页面',
          'phase.extract:page': 'OCR 逐页',
          'phase.extract:reuse': '复用页面缓存',
          'phase.chunk': '分块',
          'phase.embed': '向量化',
          'phase.skip': '跳过（无变化）',
          'phase.done': '已完成',
          'phase.error': '出错',
          'unit.perPage': '秒/页',
          'unit.day': '天',
          'unit.hour': '小时',
          'unit.min': '分钟',
          'unit.chunk': '块',
          'unit.doc': '篇',
          'trend.title': 'OCR 已完成页数趋势',
          'trend.empty': '采样点不足（每分钟最多一个点，稍后再看）',
          'trend.legend': '每 60 秒一个采样点 · 最近 {n} 个点',
          'trend.flat': '最近 {n} 个采样点内这个指标没有变化',
          'trend.min': '最低 {v}',
          'trend.max': '最高 {v}',
          'rel.justNow': '刚刚',
          'rel.minutes': '{n} 分钟前',
          'rel.hours': '{n} 小时前',
          'busy': '当前任务：{msg}',
          'busy.index': '正在建索引/向量化…',
          'busy.sync': '正在同步镜像…',
          'lastAction.title': '上次操作',
          'act.sync': '立即同步',
          'act.index': '立即建索引',
          'act.pause': '暂停',
          'act.resume': '恢复',
          'result.ok': '完成',
          'result.failed': '失败',
          'result.mirror': '镜像 {n} 篇',
          'result.skip': '跳过 {n}',
          'result.fail': '失败 {n}',
          'result.processed': '处理 {n} 篇',
          'result.chunks': '分块 {n}',
          'result.retry': '重试',
          'zoteroDiag.ok': 'Zotero 服务：正常 · 探测 total={total} items={items} · {ms} ms',
          'zoteroDiag.missing': 'Zotero 服务：未就绪 —— {error}',
          'zoteroDiag.shape': '探测能读到 total 却取不到条目，同步适配层有问题',
          'zoteroDiag.sample': '原始返回片段（前 300 字符）',
          'recent.event': '最近事件',
          'recent.sync': '最近同步',
          'recent.never': '从未',
          'index.name': '索引',
          'index.updated': '索引更新于 {time}',
          'action.pause': '暂停',
          'action.resume': '恢复',
          'action.sync': '立即同步',
          'action.index': '立即建索引',
          'action.working': '执行中…',
          'action.busy': '已有任务在跑，请稍后再试',
          'settings.title': '文献库参数',
          'settings.description': '保存后立即生效，不需要重启；只提交改动过的字段。',
          'settings.loading': '正在读取设置…',
          'settings.save': '保存',
          'settings.saving': '保存中…',
          'settings.saved': '已保存',
          'settings.nochange': '没有改动',
          'settings.effective': '当前生效值',
          'settings.invalidInt': '{key} 必须是正整数',
          'settings.custom': '自定义…',
          'settings.useList': '从列表选择',
          'settings.on': '开',
          'settings.off': '关',
          'settings.loadFailed': '读取设置失败：{msg}',
          'settings.saveFailed': '保存失败：{msg}',
          'group.connection': '连接',
          'group.models': '模型',
          'group.parsing': '解析',
          'group.sync': '同步',
          'field.zoteroDataDir': 'Zotero 数据目录',
          'field.vaultPath': 'Obsidian 库路径',
          'field.ollamaBaseUrl': 'Ollama 地址',
          'field.pythonExe': 'Python 解释器',
          'field.ocrModel': 'OCR 模型',
          'field.embedModel': '嵌入模型',
          'field.layoutModelPath': '版面模型路径',
          'field.ocrDpi': 'OCR DPI',
          'field.ocrEnabled': '启用 OCR',
          'field.chunkChars': '分块字符数',
          'field.embedBatch': '嵌入批大小',
          'field.debounceMs': '变更防抖（毫秒）',
          'field.autoSyncOnStart': '启动时自动同步',
          'field.none': '（未设置）'
        },
        en: {
          'panel.title': 'Literature library',
          'panel.description': 'Index progress, OCR queue and sync state; pause or resume automatic updates.',
          'status.running': 'Running',
          'status.paused': 'Paused',
          'status.idle': 'Idle',
          'loading': 'Reading state…',
          'error.load': 'Failed to read state: {msg}',
          'error.retry': 'Retry',
          'kpi.docs': 'Indexed documents',
          'kpi.pages': 'Pages',
          'kpi.chunks': 'Vector chunks',
          'kpi.size': 'Index size',
          'kpi.pendingDocs': 'OCR-pending docs',
          'ocr.title': 'OCR progress',
          'ocr.pending': 'Pending pages',
          'ocr.done': 'Done pages',
          'ocr.rate': 'Rate',
          'ocr.eta': 'Time left',
          'ocr.unknown': 'unknown',
          'ocr.notRunning': 'OCR is not running — click "Index now (catch up OCR)" to start it',
          'ocr.live': 'Last progress {time} · about {rate} pages/hour',
          'ocr.liveUnknown': 'Last progress {time} · rate unknown',
          'progress.title': 'Current document',
          'progress.now': 'Scanning',
          'progress.last': 'Stopped at',
          'progress.stale': 'Last run was interrupted',
          'progress.none': 'No index run yet',
          'progress.queue': 'document {i}/{n}',
          'progress.page': 'page {p}/{n}',
          'progress.ocrDone': 'OCR this document {done}/{total}',
          'progress.embedChunks': 'embedding chunk {done}/{total}',
          'progress.cached': 'cache hit',
          'progress.failed': '{n} page(s) failed OCR, retried next pass',
          'progress.pageSeconds': '{s}s/page',
          'phase.start': 'starting',
          'phase.fingerprint': 'fingerprinting',
          'phase.extract': 'scanning pages',
          'phase.extract:doc': 'scanning pages',
          'phase.extract:page': 'OCR page by page',
          'phase.extract:reuse': 'reusing page cache',
          'phase.chunk': 'chunking',
          'phase.embed': 'embedding',
          'phase.skip': 'skipped (unchanged)',
          'phase.done': 'done',
          'phase.error': 'error',
          'unit.perPage': 's/page',
          'unit.day': 'd',
          'unit.hour': 'h',
          'unit.min': 'min',
          'unit.chunk': 'chunks',
          'unit.doc': 'docs',
          'trend.title': 'OCR completed pages',
          'trend.empty': 'Not enough samples yet (at most one per minute, check back later)',
          'trend.legend': 'One sample every 60 s · last {n} points',
          'trend.flat': 'This metric did not change across the last {n} samples',
          'trend.min': 'min {v}',
          'trend.max': 'max {v}',
          'rel.justNow': 'just now',
          'rel.minutes': '{n} min ago',
          'rel.hours': '{n} h ago',
          'busy': 'Current task: {msg}',
          'busy.index': 'Building index / embeddings…',
          'busy.sync': 'Mirroring library…',
          'lastAction.title': 'Last action',
          'act.sync': 'Sync now',
          'act.index': 'Index now',
          'act.pause': 'Pause',
          'act.resume': 'Resume',
          'result.ok': 'done',
          'result.failed': 'failed',
          'result.mirror': 'mirrored {n}',
          'result.skip': 'skipped {n}',
          'result.fail': 'failed {n}',
          'result.processed': 'processed {n}',
          'result.chunks': 'chunks {n}',
          'result.retry': 'Retry',
          'zoteroDiag.ok': 'Zotero service: OK · probe total={total} items={items} · {ms} ms',
          'zoteroDiag.missing': 'Zotero service: not ready — {error}',
          'zoteroDiag.shape': 'Probe reads a total but returns no items — the sync adapter shape is wrong',
          'zoteroDiag.sample': 'Raw response snippet (first 300 chars)',
          'recent.event': 'Last event',
          'recent.sync': 'Last sync',
          'recent.never': 'never',
          'index.name': 'Index',
          'index.updated': 'Index updated {time}',
          'action.pause': 'Pause',
          'action.resume': 'Resume',
          'action.sync': 'Sync now',
          'action.index': 'Index now',
          'action.working': 'Working…',
          'action.busy': 'A task is already running, try again shortly',
          'settings.title': 'Library settings',
          'settings.description': 'Changes apply immediately, no restart; only modified keys are submitted.',
          'settings.loading': 'Reading settings…',
          'settings.save': 'Save',
          'settings.saving': 'Saving…',
          'settings.saved': 'Saved',
          'settings.nochange': 'Nothing changed',
          'settings.effective': 'Effective values',
          'settings.invalidInt': '{key} must be a positive integer',
          'settings.custom': 'Custom…',
          'settings.useList': 'Pick from list',
          'settings.on': 'on',
          'settings.off': 'off',
          'settings.loadFailed': 'Failed to read settings: {msg}',
          'settings.saveFailed': 'Save failed: {msg}',
          'group.connection': 'Connection',
          'group.models': 'Models',
          'group.parsing': 'Parsing',
          'group.sync': 'Sync',
          'field.zoteroDataDir': 'Zotero data directory',
          'field.vaultPath': 'Obsidian vault path',
          'field.ollamaBaseUrl': 'Ollama base URL',
          'field.pythonExe': 'Python executable',
          'field.ocrModel': 'OCR model',
          'field.embedModel': 'Embedding model',
          'field.layoutModelPath': 'Layout model path',
          'field.ocrDpi': 'OCR DPI',
          'field.ocrEnabled': 'Enable OCR',
          'field.chunkChars': 'Chunk characters',
          'field.embedBatch': 'Embedding batch',
          'field.debounceMs': 'Change debounce (ms)',
          'field.autoSyncOnStart': 'Sync on start',
          'field.none': '(not set)'
        }
      }

      var CSS = [
        '.oke-panel{box-sizing:border-box;display:flex;flex-direction:column;gap:10px;height:100%;overflow-y:auto;padding:12px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:12px;line-height:1.5}',
        '.oke-head{display:flex;align-items:center;gap:8px;min-width:0}',
        '.oke-title{margin:0;flex:1;min-width:0;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.oke-pill{display:inline-flex;align-items:center;gap:5px;flex:none;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:1px 8px;font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2)}',
        '.oke-pill .oke-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-secondary)}',
        '.oke-pill-running{color:var(--dsw-alias-state-success-primary)}',
        '.oke-pill-running .oke-dot{background:var(--dsw-alias-state-success-primary)}',
        '.oke-pill-paused{color:var(--dsw-alias-state-warn-primary)}',
        '.oke-pill-paused .oke-dot{background:var(--dsw-alias-state-warn-primary)}',
        '.oke-error{display:flex;align-items:flex-start;gap:8px;border:1px solid var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);color:var(--dsw-alias-state-error-primary);border-radius:8px;padding:6px 8px}',
        '.oke-error-text{flex:1;min-width:0;overflow-wrap:anywhere}',
        '.oke-btn{font:inherit;font-size:11px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:6px;padding:3px 10px}',
        '.oke-btn:hover:enabled{border-color:var(--dsw-alias-label-secondary)}',
        '.oke-btn:disabled{opacity:.5;cursor:default}',
        '.oke-btn-primary{background:var(--dsw-alias-button-primary-fill);border-color:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}',
        '.oke-kpis{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}',
        '.oke-stack{display:flex;flex-direction:column;gap:10px}',
        '.oke-kpi{display:flex;flex-direction:column;gap:1px;min-width:0;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);border-radius:8px;padding:7px 9px}',
        '.oke-kpi-label{color:var(--dsw-alias-label-secondary);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.oke-kpi-value{font-size:16px;font-weight:600;font-variant-numeric:tabular-nums}',
        '.oke-kpi-sub{color:var(--dsw-alias-label-secondary);font-size:10px;font-variant-numeric:tabular-nums}',
        '.oke-section{display:flex;flex-direction:column;gap:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:8px;padding:8px 10px}',
        '.oke-section-title{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin:0;font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary)}',
        '.oke-section-title b{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
        '.oke-spark{display:block;width:100%;height:52px}',
        '.oke-spark-base{stroke:var(--dsw-alias-border-l1);stroke-width:1}',
        '.oke-spark-line{fill:none;stroke:var(--dsw-alias-brand-primary);stroke-width:1.5}',
        '.oke-spark-wrap{display:flex;flex-direction:column;gap:2px}',
        '.oke-spark-meta{display:flex;justify-content:space-between;gap:8px;color:var(--dsw-alias-label-secondary);font-size:10px;font-variant-numeric:tabular-nums}',
        '.oke-bar{height:6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);overflow:hidden}',
        '.oke-bar-fill{height:100%;background:var(--dsw-alias-brand-primary);border-radius:999px;transition:width .3s ease}',
        '.oke-bar-meta{display:flex;justify-content:space-between;gap:8px;color:var(--dsw-alias-label-secondary);font-size:10px;font-variant-numeric:tabular-nums}',
        '.oke-rows{display:flex;flex-direction:column;gap:3px}',
        '.oke-row{display:flex;justify-content:space-between;gap:10px;font-size:11px}',
        '.oke-row-k{color:var(--dsw-alias-label-secondary);white-space:nowrap}',
        '.oke-row-v{color:var(--dsw-alias-label-primary);text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.oke-actions{display:flex;flex-wrap:wrap;gap:6px}',
        '.oke-msg{color:var(--dsw-alias-state-success-primary);font-size:11px;overflow-wrap:anywhere}',
        '.oke-muted{color:var(--dsw-alias-label-secondary);font-size:11px}',
        '.oke-hint{color:var(--dsw-alias-label-secondary);font-size:11px;overflow-wrap:anywhere;word-break:break-all}',
        '.oke-warn{border:1px solid var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,transparent);color:var(--dsw-alias-state-warn-primary);border-radius:6px;padding:4px 7px;font-size:11px}',
        '.oke-ocr-live{color:var(--dsw-alias-state-success-primary);font-size:11px;font-variant-numeric:tabular-nums}',
        '.oke-progress-doc{font-size:12px;font-weight:600;word-break:break-word;color:var(--dsw-alias-label-primary)}',
        '.oke-progress-note{font-size:11px;color:var(--dsw-alias-label-secondary);word-break:break-word}',
        '.oke-result-ok{color:var(--dsw-alias-state-success-primary)}',
        '.oke-result-failed{color:var(--dsw-alias-state-error-primary)}',
        '.oke-result-text{font-size:11px;overflow-wrap:anywhere}',
        '.oke-result-error{color:var(--dsw-alias-state-error-primary);font-size:11px;overflow-wrap:anywhere}',
        '.oke-diag{display:flex;flex-direction:column;gap:3px;border-top:1px dashed var(--dsw-alias-border-l1);padding-top:6px;margin-top:2px}',
        '.oke-details{font-size:11px;color:var(--dsw-alias-label-secondary)}',
        '.oke-details summary{cursor:pointer;font-size:11px}',
        '.oke-pre{margin:4px 0 0;padding:6px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-layer-2);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10px;line-height:1.4;white-space:pre-wrap;word-break:break-all;max-height:140px;overflow:auto;user-select:text}',
        '.oke-settings{box-sizing:border-box;display:flex;flex-direction:column;gap:14px;max-width:880px;padding:4px 2px 18px;color:var(--dsw-alias-label-primary);font-size:12px}',
        '.oke-settings-head h3{margin:0 0 2px;font-size:14px;font-weight:600}',
        '.oke-settings-head p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px}',
        '.oke-group{display:flex;flex-direction:column;gap:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:10px;padding:12px 14px}',
        '.oke-group-title{margin:0;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}',
        '.oke-field{display:flex;flex-direction:column;gap:4px;min-width:0}',
        '.oke-field-label{font-size:11px;color:var(--dsw-alias-label-secondary)}',
        '.oke-input,.oke-select{box-sizing:border-box;width:100%;font:inherit;font-size:12px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:4px 8px;outline:none}',
        '.oke-input:focus,.oke-select:focus{border-color:var(--dsw-alias-brand-primary)}',
        '.oke-row-inline{display:flex;align-items:center;gap:8px;min-width:0}',
        '.oke-row-inline .oke-input{flex:1}',
        '.oke-toggle{position:relative;flex:none;width:34px;height:18px;padding:0;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-bg-layer-2);cursor:pointer}',
        '.oke-toggle-dot{position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:var(--dsw-alias-label-secondary);transition:transform .15s ease,background .15s ease}',
        '.oke-toggle-on{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}',
        '.oke-toggle-on .oke-toggle-dot{transform:translateX(16px);background:var(--dsw-alias-label-primary-foreground)}',
        '.oke-footer{display:flex;align-items:center;gap:10px;flex-wrap:wrap}'
      ].join('')

      // ---------------------------------------------------------------- utils

      function fill(text, params) {
        var out = String(text === undefined ? '' : text)
        if (!params) return out
        Object.keys(params).forEach(function (key) {
          out = out.split('{' + key + '}').join(String(params[key]))
        })
        return out
      }

      function readableError(error) {
        if (!error) return 'unknown error'
        if (typeof error === 'string') return error
        if (error.message !== undefined && error.message !== null) return String(error.message)
        return String(error)
      }

      function num(value) {
        var n = Number(value)
        return Number.isFinite(n) ? n : 0
      }

      function arr(value) {
        if (!Array.isArray(value)) return []
        return value.filter(function (item) { return typeof item === 'string' && item !== '' })
      }

      function fmtNum(value) {
        var n = Number(value)
        return Number.isFinite(n) ? n.toLocaleString('en-US') : '—'
      }

      function fmtMb(value) {
        var n = Number(value)
        if (!Number.isFinite(n) || n <= 0) return '—'
        if (n >= 1024) return (n / 1024).toFixed(2) + ' GB'
        return Math.round(n) + ' MB'
      }

      function fmtRate(secPerPage, t) {
        var n = Number(secPerPage)
        if (!Number.isFinite(n) || n <= 0) return '—'
        return n.toFixed(1) + ' ' + t('unit.perPage')
      }

      function fmtEta(hours, t) {
        // Number(null) 是 0，必须先挡掉 null/undefined，否则会显示"预计剩余 1 分钟"。
        if (hours === null || hours === undefined) return '—'
        var n = Number(hours)
        if (!Number.isFinite(n) || n <= 0) return '—'
        if (n >= 24) return (n / 24).toFixed(1) + ' ' + t('unit.day')
        if (n >= 1) return n.toFixed(1) + ' ' + t('unit.hour')
        return Math.max(1, Math.round(n * 60)) + ' ' + t('unit.min')
      }

      function fmtTime(iso, t) {
        if (!iso) return t('recent.never')
        var date = new Date(iso)
        if (isNaN(date.getTime())) return String(iso)
        return date.toLocaleString()
      }

      /** 相对时间："刚刚 / N 分钟前 / N 小时前"，超过一天退回绝对时间。 */
      function fmtRelative(iso, t) {
        if (!iso) return t('recent.never')
        var date = new Date(iso)
        if (isNaN(date.getTime())) return String(iso)
        var diff = Date.now() - date.getTime()
        if (!Number.isFinite(diff)) return String(iso)
        if (diff < 0) diff = 0
        var minutes = Math.floor(diff / 60000)
        if (minutes < 1) return t('rel.justNow')
        if (minutes < 60) return fill(t('rel.minutes'), { n: minutes })
        var hours = Math.floor(minutes / 60)
        if (hours < 24) return fill(t('rel.hours'), { n: hours })
        return fmtTime(iso, t)
      }

      /** 趋势折线的纯数据：值序列 + min/max + 是否全程不变（不变就不画平线）。 */
      function trendSummary(points, pick) {
        var list = Array.isArray(points) ? points : []
        var values = list.map(function (point) { return num(point && point[pick]) })
        var min = values.length > 0 ? Math.min.apply(null, values) : 0
        var max = values.length > 0 ? Math.max.apply(null, values) : 0
        return { values: values, min: min, max: max, flat: values.length > 0 && min === max }
      }

      /**
       * 动作结果摘要文本：sync 看 mirrored/skipped/failed，index 看 processed/chunks；
       * payload 里没有的项不显示。失败时返回 error 原文。
       */
      function actionSummaryText(lastAction, result, t) {
        if (!result || typeof result !== 'object') return ''
        if (result.ok === false) return String(result.error || t('result.failed'))
        var summary = result.summary && typeof result.summary === 'object' ? result.summary : {}
        var action = lastAction && lastAction.action ? String(lastAction.action) : ''
        var has = function (key) { return Object.prototype.hasOwnProperty.call(summary, key) }
        var parts = []
        if (action === 'sync' || has('mirrored') || has('synced')) {
          if (has('mirrored') || has('synced')) {
            parts.push(fill(t('result.mirror'), { n: fmtNum(has('mirrored') ? summary.mirrored : summary.synced) }))
          }
          if (has('skipped') || has('unchanged')) {
            parts.push(fill(t('result.skip'), { n: fmtNum(has('skipped') ? summary.skipped : summary.unchanged) }))
          }
        } else {
          if (has('processed')) parts.push(fill(t('result.processed'), { n: fmtNum(summary.processed) }))
          if (has('chunks')) parts.push(fill(t('result.chunks'), { n: fmtNum(summary.chunks) }))
        }
        if (has('failed')) parts.push(fill(t('result.fail'), { n: fmtNum(summary.failed) }))
        return parts.join(' / ')
      }

      function insertStyles(css) {
        if (typeof document === 'undefined' || !document.head) return function () {}
        var key = 'dsh-obsidian-knowledge-evo/client.css'
        var existing = document.querySelector('style[data-plugin-css="' + key + '"]')
        if (existing) return function () {}
        var tag = document.createElement('style')
        tag.setAttribute('data-plugin', 'dsh-obsidian-knowledge-evo')
        tag.setAttribute('data-plugin-css', key)
        tag.textContent = css
        document.head.appendChild(tag)
        return function () {
          try { if (tag.parentNode) tag.parentNode.removeChild(tag) } catch (error) { /* already gone */ }
        }
      }

      // ------------------------------------------------------------------ api

      function post(route, body) {
        var init = {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body || {})
        }
        return fetch(ROUTE + route, init).then(function (response) {
          return response.json().catch(function () {
            throw new Error('HTTP ' + response.status)
          }).then(function (data) {
            if (data && data.ok === true) return data.value
            var error = data && data.error
            var message = error && error.message
              ? error.message
              : (error && error.code ? error.code : 'HTTP ' + response.status)
            throw new Error(String(message))
          })
        })
      }

      // ---------------------------------------------------------------- hooks

      function useT(props) {
        var forcePair = useState(0)
        var force = forcePair[1]
        useEffect(function () {
          if (!localeSvc || typeof localeSvc.subscribe !== 'function') return undefined
          return localeSvc.subscribe(function () { force(function (value) { return value + 1 }) })
        }, [])
        return function t(key, params) {
          if (props && typeof props.t === 'function') {
            try { return props.t(key, params) } catch (error) { /* fall through */ }
          }
          if (localeSvc && typeof localeSvc.bind === 'function') {
            try { return localeSvc.bind(NS)(key, params) } catch (error) { /* fall through */ }
          }
          return fill(DICT.zh[key] || key, params)
        }
      }

      // ------------------------------------------------------------- controls

      function Btn(props) {
        return h('button', {
          type: 'button',
          className: 'oke-btn' + (props.primary ? ' oke-btn-primary' : ''),
          disabled: props.disabled === true,
          onClick: props.onClick
        }, props.label)
      }

      function Toggle(props) {
        return h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': props.checked === true,
          'aria-label': props.label,
          className: 'oke-toggle' + (props.checked === true ? ' oke-toggle-on' : ''),
          onClick: function () { props.onChange(props.checked !== true) }
        }, h('span', { className: 'oke-toggle-dot' }))
      }

      function Kpi(props) {
        return h('div', { className: 'oke-kpi' },
          h('div', { className: 'oke-kpi-label', title: props.label }, props.label),
          h('div', { className: 'oke-kpi-value' }, props.value),
          props.sub ? h('div', { className: 'oke-kpi-sub' }, props.sub) : null
        )
      }

      function StatusPill(props) {
        var t = props.t
        var status = props.status
        return h('span', { className: 'oke-pill oke-pill-' + status },
          h('span', { className: 'oke-dot' }),
          t('status.' + status)
        )
      }

      function Spark(props) {
        var trend = Array.isArray(props.trend) ? props.trend : []
        if (trend.length < 2) return h('div', { className: 'oke-muted' }, props.t('trend.empty'))
        var summary = trendSummary(trend, props.pick)
        // 全程不变就不画平线——平线只会让人以为坏了。
        if (summary.flat) {
          return h('div', { className: 'oke-muted' }, fill(props.t('trend.flat'), { n: trend.length }))
        }
        var max = Math.max.apply(null, summary.values.concat([1]))
        var width = summary.values.length
        var points = summary.values.map(function (value, index) {
          var x = (index * (width - 1)) / (width - 1)
          var y = 56 - (value / max) * 46
          return x.toFixed(2) + ',' + y.toFixed(2)
        }).join(' ')
        var svg = h('svg', {
          className: 'oke-spark',
          viewBox: '0 0 ' + width + ' 60',
          preserveAspectRatio: 'none',
          role: 'img',
          'aria-label': props.label
        },
          h('line', { className: 'oke-spark-base', x1: 0, y1: 56, x2: width, y2: 56 }),
          h('polyline', {
            className: 'oke-spark-line',
            points: points,
            vectorEffect: 'non-scaling-stroke'
          })
        )
        // 折线两端标最低/最高，读者不用猜纵轴代表什么。
        return h('div', { className: 'oke-spark-wrap' },
          svg,
          h('div', { className: 'oke-spark-meta' },
            h('span', null, fill(props.t('trend.min'), { v: fmtNum(summary.min) })),
            h('span', null, fill(props.t('trend.max'), { v: fmtNum(summary.max) }))
          )
        )
      }

      // ---------------------------------------------------------------- panel

      function statusOf(snapshot) {
        if (!snapshot) return 'idle'
        var state = snapshot.state || {}
        if (state.paused === true) return 'paused'
        if (snapshot.busy) return 'running'
        if (snapshot.ocr && snapshot.ocr.running === true) return 'running'
        if (snapshot.progress && snapshot.progress.state === 'running') return 'running'
        return 'idle'
      }

      function LibraryPanel(props) {
        var t = useT(props)
        var snapPair = useState(null)
        var snap = snapPair[0]
        var setSnap = snapPair[1]
        var errPair = useState(null)
        var error = errPair[0]
        var setError = errPair[1]
        var msgPair = useState(null)
        var message = msgPair[0]
        var setMessage = msgPair[1]
        var pendingPair = useState(null)
        var pending = pendingPair[0]
        var setPending = pendingPair[1]
        var noncePair = useState(0)
        var nonce = noncePair[0]
        var setNonce = noncePair[1]
        var aliveRef = useRef(true)
        var visible = !props || props.visible !== false

        useEffect(function () {
          aliveRef.current = true
          if (!visible) {
            return function () { aliveRef.current = false }
          }
          var tick = function () {
            post('state', {}).then(function (value) {
              if (!aliveRef.current) return
              setSnap(value)
              setError(null)
            }).catch(function (cause) {
              if (!aliveRef.current) return
              setError(t('error.load', { msg: readableError(cause) }))
            })
          }
          tick()
          var timer = setInterval(tick, POLL_MS)
          return function () {
            aliveRef.current = false
            clearInterval(timer)
          }
        }, [visible, nonce])

        var runAction = function (action) {
          if (pending !== null) return
          setPending(action)
          setMessage(null)
          setError(null)
          post('act', { action: action }).then(function (value) {
            if (!aliveRef.current) return
            setPending(null)
            setMessage(value && value.message ? String(value.message) : t('action.working'))
            return post('state', {}).then(function (next) {
              if (aliveRef.current) setSnap(next)
            }).catch(function () { /* the next poll retries */ })
          }).catch(function (cause) {
            if (!aliveRef.current) return
            setPending(null)
            setError(readableError(cause))
          })
        }

        var children = [
          h('div', { className: 'oke-head', key: 'head' },
            h('h2', { className: 'oke-title', title: t('panel.description') }, t('panel.title')),
            h(StatusPill, { status: statusOf(snap), t: t })
          )
        ]

        if (error) {
          children.push(h('div', { className: 'oke-error', role: 'alert', key: 'error' },
            h('span', { className: 'oke-error-text' }, error),
            h(Btn, {
              label: t('error.retry'),
              onClick: function () { setError(null); setNonce(nonce + 1) }
            })
          ))
        }

        if (!snap && !error) {
          children.push(h('div', { className: 'oke-muted', key: 'loading' }, t('loading')))
        }

        if (snap) children.push(h(PanelBody, { key: 'body', snap: snap, t: t, onRetry: runAction }))

        children.push(h('div', { className: 'oke-actions', key: 'actions' },
          h(Btn, {
            label: pending === 'pause' ? t('action.working') : t('action.pause'),
            disabled: !snap || pending !== null || (snap.state && snap.state.paused === true),
            onClick: function () { runAction('pause') }
          }),
          h(Btn, {
            label: pending === 'resume' ? t('action.working') : t('action.resume'),
            disabled: !snap || pending !== null || !(snap.state && snap.state.paused === true),
            onClick: function () { runAction('resume') }
          }),
          h(Btn, {
            label: pending === 'sync' ? t('action.working') : t('action.sync'),
            disabled: !snap || pending !== null,
            onClick: function () { runAction('sync') }
          }),
          h(Btn, {
            label: pending === 'index' ? t('action.working') : t('action.index'),
            primary: true,
            disabled: !snap || pending !== null,
            onClick: function () { runAction('index') }
          })
        ))

        if (message) children.push(h('div', { className: 'oke-msg', role: 'status', key: 'msg' }, message))
        if (snap && snap.baseDir) children.push(h('div', { className: 'oke-hint', key: 'base' }, String(snap.baseDir)))

        return h('div', { className: 'oke-panel' }, children)
      }

      function PanelBody(props) {
        var snap = props.snap
        var t = props.t
        var index = snap.index || {}
        var ocr = snap.ocr || {}
        var state = snap.state || {}
        var trend = Array.isArray(snap.trend) ? snap.trend : []
        var done = num(ocr.donePages)
        var pendingPages = num(ocr.pendingPages)
        var total = done + pendingPages
        var percent = total > 0 ? Math.round((done / total) * 100) : 0

        var kpis = h('div', { className: 'oke-kpis' },
          h(Kpi, {
            label: t('kpi.docs'),
            value: fmtNum(index.docs),
            sub: num(ocr.pendingDocs) > 0 ? t('kpi.pendingDocs') + ' ' + fmtNum(ocr.pendingDocs) : null
          }),
          h(Kpi, { label: t('kpi.pages'), value: fmtNum(index.pages) }),
          h(Kpi, { label: t('kpi.chunks'), value: fmtNum(index.count) }),
          h(Kpi, { label: t('kpi.size'), value: fmtMb(index.mb) })
        )

        // busy 是控制器里的阶段名（index/sync），翻成人话再显示。
        var busyText = snap.busy === 'index' ? t('busy.index') : (snap.busy === 'sync' ? t('busy.sync') : String(snap.busy))
        var busy = snap.busy
          ? h('div', { className: 'oke-muted' }, t('busy', { msg: busyText }))
          : null

        // 当前文献：host 把逐页进度写到 progress.json，面板据此显示"扫到哪一篇、第几页"。
        var prog = snap.progress && typeof snap.progress === 'object' ? snap.progress : null
        var progressSection = null
        if (prog && prog.docId) {
          var ppages = prog.pages && typeof prog.pages === 'object' ? prog.pages : {}
          var pageTotal = num(ppages.total)
          var pageDone = num(ppages.done)
          var pagePct = pageTotal > 0 ? Math.round((pageDone / pageTotal) * 100) : 0
          var progTitle = String(prog.title || prog.docId)
          var progState = prog.state === 'running' ? t('progress.now')
            : (prog.state === 'stale' ? t('progress.stale') : t('progress.last'))
          var queueText = num(prog.docTotal) > 0
            ? fill(t('progress.queue'), { i: fmtNum(prog.docIndex), n: fmtNum(prog.docTotal) })
            : ''
          var phaseText = prog.phase ? t('phase.' + prog.phase) : ''
          var pageText = pageTotal > 0
            ? fill(t('progress.page'), { p: fmtNum(pageDone), n: fmtNum(pageTotal) })
            : ''
          var ocrText = num(ppages.ocrTotal) > 0
            ? fill(t('progress.ocrDone'), { done: fmtNum(ppages.ocrDone), total: fmtNum(ppages.ocrTotal) })
            : ''
          var lastPage = prog.lastPage && num(prog.lastPage.no) > 0
            ? ['#' + fmtNum(prog.lastPage.no),
              prog.lastPage.ocr ? 'OCR' : '',
              prog.lastPage.cached ? t('progress.cached') : '',
              num(prog.lastPage.seconds) > 0 ? fill(t('progress.pageSeconds'), { s: prog.lastPage.seconds }) : ''
            ].filter(Boolean).join(' · ')
            : ''
          var failText = num(ocr.failedPages) > 0 ? fill(t('progress.failed'), { n: fmtNum(ocr.failedPages) }) : ''
          var pchunks = prog.chunks && typeof prog.chunks === 'object' ? prog.chunks : {}
          var chunkText = num(pchunks.total) > 0
            ? fill(t('progress.embedChunks'), { done: fmtNum(pchunks.done), total: fmtNum(pchunks.total) })
            : ''
          progressSection = h('section', { className: 'oke-section' },
            h('h3', { className: 'oke-section-title' },
              h('span', null, t('progress.title')),
              h('b', null, progState)
            ),
            h('div', { className: 'oke-progress-doc', title: progTitle }, progTitle + '（' + prog.docId + '）'),
            h('div', { className: 'oke-progress-note' }, [queueText, phaseText].filter(Boolean).join(' · ')),
            pageTotal > 0
              ? h('div', { className: 'oke-bar' },
                h('div', { className: 'oke-bar-fill', style: { width: pagePct + '%' } }))
              : null,
            h('div', { className: 'oke-bar-meta' },
              h('span', null, pageText),
              h('span', null, ocrText)
            ),
            chunkText ? h('div', { className: 'oke-hint' }, chunkText) : null,
            lastPage ? h('div', { className: 'oke-hint' }, lastPage) : null,
            failText ? h('div', { className: 'oke-warn' }, failText) : null,
            prog.message ? h('div', { className: 'oke-progress-note' }, prog.message) : null
          )
        }

        // 到底在不在跑 OCR：host 以"任务槽占着 index，或进度两分钟内更新过"判定。
        var ocrNote = null
        if (ocr.running === true) {
          var lastAdvance = fmtRelative(ocr.lastAdvanceAt, t)
          ocrNote = h('div', { className: 'oke-ocr-live' },
            ocr.advancePerHour === null || ocr.advancePerHour === undefined
              ? fill(t('ocr.liveUnknown'), { time: lastAdvance })
              : fill(t('ocr.live'), { time: lastAdvance, rate: fmtNum(ocr.advancePerHour) })
          )
        } else if (pendingPages > 0) {
          ocrNote = h('div', { className: 'oke-warn', role: 'status' }, t('ocr.notRunning'))
        }

        var ocrSection = h('section', { className: 'oke-section' },
          h('h3', { className: 'oke-section-title' },
            h('span', null, t('ocr.title')),
            h('b', null, percent + '%')
          ),
          h('div', { className: 'oke-bar' },
            h('div', { className: 'oke-bar-fill', style: { width: percent + '%' } })
          ),
          h('div', { className: 'oke-bar-meta' },
            h('span', null, t('ocr.done') + ' ' + fmtNum(done)),
            h('span', null, t('ocr.pending') + ' ' + fmtNum(pendingPages))
          ),
          h('div', { className: 'oke-rows' },
            h(InfoRow, { label: t('ocr.rate'), value: fmtRate(ocr.secPerPage, t) }),
            h(InfoRow, { label: t('ocr.eta'), value: fmtEta(ocr.etaHours, t) })
          ),
          ocrNote
        )

        var trendSection = h('section', { className: 'oke-section' },
          h('h3', { className: 'oke-section-title' },
            h('span', null, t('trend.title')),
            h('b', null, t('trend.legend', { n: trend.length }))
          ),
          h(Spark, { trend: trend, pick: 'ocrPages', t: t, label: t('trend.title') })
        )

        // 上一次动作 + 结果（act 立即返回后，后台任务的成功/失败都在这里落下）。
        var lastAction = snap.lastAction && typeof snap.lastAction === 'object' ? snap.lastAction : null
        var lastResult = snap.lastActionResult && typeof snap.lastActionResult === 'object' ? snap.lastActionResult : null
        var actionSection = null
        if (lastAction || lastResult) {
          var action = lastAction && lastAction.action ? String(lastAction.action) : ''
          var when = lastAction && lastAction.startedAt ? fmtRelative(lastAction.startedAt, t) : ''
          var actionLabel = action ? t('act.' + action) : t('lastAction.title')
          var failed = lastResult !== null && lastResult.ok === false
          var summaryText = lastResult ? actionSummaryText(lastAction, lastResult, t) : ''
          actionSection = h('section', { className: 'oke-section' },
            h('h3', { className: 'oke-section-title' },
              h('span', null, t('lastAction.title') + (when ? ' · ' + when : '')),
              h('b', { className: failed ? 'oke-result-failed' : 'oke-result-ok' },
                actionLabel + ' ' + (failed ? t('result.failed') : t('result.ok')))
            ),
            summaryText
              ? h('div', { className: failed ? 'oke-result-error' : 'oke-result-text' }, summaryText)
              : null,
            failed && action
              ? h('div', { className: 'oke-actions' },
                h(Btn, {
                  label: t('result.retry'),
                  onClick: function () { if (typeof props.onRetry === 'function') props.onRetry(action) }
                }))
              : null
          )
        }

        var recentSection = h('section', { className: 'oke-section' },
          h('h3', { className: 'oke-section-title' }, h('span', null, t('recent.event'))),
          h('div', { className: 'oke-rows' },
            h(InfoRow, { label: t('recent.event'), value: fmtTime(state.lastEventAt, t) }),
            h(InfoRow, { label: t('recent.sync'), value: fmtTime(state.lastSyncAt, t) }),
            h(InfoRow, {
              label: t('index.name'),
              value: index.name
                ? String(index.name) + (index.dim ? ' · ' + index.dim + 'd' : '')
                : '—'
            })
          ),
          index.updatedAt ? h('div', { className: 'oke-hint' }, t('index.updated', { time: fmtTime(index.updatedAt, t) })) : null
        )

        // 面板最底部的 Zotero 服务诊断：镜像同步为 0 篇时，先看这一行。
        var zoteroDiag = snap.zoteroDiag && typeof snap.zoteroDiag === 'object' ? snap.zoteroDiag : null
        var diagSection = null
        if (zoteroDiag) {
          var probe = zoteroDiag.probe && typeof zoteroDiag.probe === 'object' ? zoteroDiag.probe : {}
          var diagError = probe.error ? String(probe.error) : ''
          var diagOk = zoteroDiag.service === 'ok' && !diagError
          var diagLine = diagOk
            ? fill(t('zoteroDiag.ok'), {
              total: fmtNum(probe.total),
              items: fmtNum(probe.items),
              ms: probe.ms === null || probe.ms === undefined ? '—' : fmtNum(probe.ms)
            })
            : fill(t('zoteroDiag.missing'), { error: diagError || '—' })
          var shapeHint = diagOk && num(probe.total) > 0 && num(probe.items) === 0
            ? h('div', { className: 'oke-muted' }, t('zoteroDiag.shape'))
            : null
          var sample = probe.sample ? String(probe.sample) : ''
          diagSection = h('div', { className: 'oke-diag' },
            h('div', { className: 'oke-hint' }, diagLine),
            shapeHint,
            sample
              ? h('details', { className: 'oke-details' },
                h('summary', null, t('zoteroDiag.sample')),
                h('pre', { className: 'oke-pre' }, sample))
              : null
          )
        }

        return h('div', { className: 'oke-stack' },
          kpis, busy, progressSection, ocrSection, trendSection, actionSection, recentSection, diagSection)
      }

      function InfoRow(props) {
        return h('div', { className: 'oke-row' },
          h('span', { className: 'oke-row-k', title: props.label }, props.label),
          h('span', { className: 'oke-row-v', title: String(props.value) }, props.value)
        )
      }

      // ------------------------------------------------------------- settings

      var GROUPS = [
        {
          id: 'connection',
          fields: [
            { key: 'zoteroDataDir', type: 'text' },
            { key: 'vaultPath', type: 'text' },
            { key: 'ollamaBaseUrl', type: 'text' },
            { key: 'pythonExe', type: 'text' }
          ]
        },
        {
          id: 'models',
          fields: [
            { key: 'ocrModel', type: 'model', list: 'vision' },
            { key: 'embedModel', type: 'model', list: 'embedding' },
            { key: 'layoutModelPath', type: 'text' }
          ]
        },
        {
          id: 'parsing',
          fields: [
            { key: 'ocrDpi', type: 'int' },
            { key: 'ocrEnabled', type: 'bool' },
            { key: 'chunkChars', type: 'int' },
            { key: 'embedBatch', type: 'int' }
          ]
        },
        {
          id: 'sync',
          fields: [
            { key: 'debounceMs', type: 'int' },
            { key: 'autoSyncOnStart', type: 'bool' }
          ]
        }
      ]

      var FIELDS = []
      GROUPS.forEach(function (group) {
        group.fields.forEach(function (field) {
          field.group = group.id
          FIELDS.push(field)
        })
      })

      function normalizeForm(settings) {
        var source = settings && typeof settings === 'object' ? settings : {}
        var out = {}
        FIELDS.forEach(function (field) {
          var raw = source[field.key]
          if (field.type === 'bool') out[field.key] = raw !== false
          else out[field.key] = raw === undefined || raw === null ? '' : String(raw)
        })
        return out
      }

      function formatValue(value, t) {
        if (value === undefined || value === null || value === '') return t('field.none')
        if (typeof value === 'boolean') return value ? t('settings.on') : t('settings.off')
        return String(value)
      }

      function SettingsPage(props) {
        var t = useT(props)
        var snapPair = useState(null)
        var snap = snapPair[0]
        var setSnap = snapPair[1]
        var modelsPair = useState({ vision: [], embedding: [] })
        var models = modelsPair[0]
        var setModels = modelsPair[1]
        var formPair = useState(null)
        var form = formPair[0]
        var setForm = formPair[1]
        var initialPair = useState(null)
        var initial = initialPair[0]
        var setInitial = initialPair[1]
        var errPair = useState(null)
        var error = errPair[0]
        var setError = errPair[1]
        var noticePair = useState(null)
        var notice = noticePair[0]
        var setNotice = noticePair[1]
        var savingPair = useState(false)
        var saving = savingPair[0]
        var setSaving = savingPair[1]
        var customPair = useState({})
        var customKeys = customPair[0]
        var setCustomKeys = customPair[1]
        var aliveRef = useRef(true)

        var adopt = function (value, list) {
          var settings = value && value.settings && typeof value.settings === 'object' ? value.settings : {}
          setSnap(value || null)
          setForm(normalizeForm(settings))
          setInitial(normalizeForm(settings))
          setNotice(null)
          if (list) setModels({ vision: arr(list.vision), embedding: arr(list.embedding) })
          else if (value && value.models) setModels({ vision: arr(value.models.vision), embedding: arr(value.models.embedding) })
        }

        var load = function () {
          setError(null)
          post('state', {}).then(function (value) {
            if (!aliveRef.current) return
            adopt(value, null)
            return post('models', {}).then(function (list) {
              if (!aliveRef.current) return
              if (list) setModels({ vision: arr(list.vision), embedding: arr(list.embedding) })
            }).catch(function () { /* models are optional; state.models is the fallback */ })
          }).catch(function (cause) {
            if (!aliveRef.current) return
            setError(t('settings.loadFailed', { msg: readableError(cause) }))
          })
        }

        useEffect(function () {
          aliveRef.current = true
          load()
          return function () { aliveRef.current = false }
        }, [])

        var setField = function (key, value) {
          setForm(function (prev) {
            var next = Object.assign({}, prev || {})
            next[key] = value
            return next
          })
        }

        var setCustom = function (key, value) {
          setCustomKeys(function (prev) {
            var next = Object.assign({}, prev || {})
            next[key] = value
            return next
          })
        }

        var save = function () {
          if (saving || !form || !initial) return
          var patch = {}
          var invalid = null
          FIELDS.forEach(function (field) {
            var value = form[field.key]
            if (field.type === 'bool') {
              if (value !== initial[field.key]) patch[field.key] = value === true
              return
            }
            var text = value === undefined || value === null ? '' : String(value)
            if (text === String(initial[field.key] === undefined ? '' : initial[field.key])) return
            if (field.type === 'int') {
              var parsed = Number(text)
              if (!Number.isInteger(parsed) || parsed < 1) {
                if (invalid === null) invalid = field.key
                return
              }
              patch[field.key] = parsed
            } else {
              patch[field.key] = text
            }
          })
          if (invalid !== null) {
            setError(t('settings.invalidInt', { key: t('field.' + invalid) }))
            return
          }
          if (Object.keys(patch).length === 0) {
            setError(null)
            setNotice(t('settings.nochange'))
            return
          }
          setSaving(true)
          setError(null)
          setNotice(null)
          post('settings', { patch: patch }).then(function (value) {
            if (!aliveRef.current) return
            setSaving(false)
            setNotice(t('settings.saved'))
            var settings = value && typeof value === 'object' ? value : null
            if (settings) {
              setSnap(function (prev) {
                return Object.assign({}, prev || {}, { settings: settings })
              })
              setForm(normalizeForm(settings))
              setInitial(normalizeForm(settings))
            }
          }).catch(function (cause) {
            if (!aliveRef.current) return
            setSaving(false)
            setError(t('settings.saveFailed', { msg: readableError(cause) }))
          })
        }

        var renderField = function (field) {
          var key = field.key
          var id = 'oke-field-' + key
          var value = form ? form[key] : ''
          var control = null
          if (field.type === 'bool') {
            control = h('div', { className: 'oke-row-inline' },
              h(Toggle, {
                checked: value === true,
                label: t('field.' + key),
                onChange: function (next) { setField(key, next) }
              }),
              h('span', { className: 'oke-hint' }, value === true ? t('settings.on') : t('settings.off'))
            )
          } else if (field.type === 'model') {
            var list = models[field.list] || []
            var current = value === undefined || value === null ? '' : String(value)
            var isCustom = customKeys[key] === true || (current !== '' && list.indexOf(current) < 0)
            if (isCustom) {
              control = h('div', { className: 'oke-row-inline' },
                h('input', {
                  id: id,
                  className: 'oke-input',
                  type: 'text',
                  value: current,
                  spellCheck: false,
                  onChange: function (event) { setField(key, event.target.value) }
                }),
                h(Btn, {
                  label: t('settings.useList'),
                  onClick: function () {
                    setCustom(key, false)
                    if (list.length > 0 && list.indexOf(current) < 0) setField(key, list[0])
                  }
                })
              )
            } else {
              control = h('select', {
                id: id,
                className: 'oke-select',
                value: current === '' ? '' : current,
                onChange: function (event) {
                  var next = event.target.value
                  if (next === '__custom__') setCustom(key, true)
                  else setField(key, next)
                }
              },
                h('option', { value: '' }, '—'),
                list.map(function (option) { return h('option', { key: option, value: option }, option) }),
                h('option', { value: '__custom__' }, t('settings.custom'))
              )
            }
          } else {
            control = h('input', {
              id: id,
              className: 'oke-input',
              type: field.type === 'int' ? 'number' : 'text',
              min: field.type === 'int' ? 1 : undefined,
              value: value === undefined || value === null ? '' : String(value),
              spellCheck: false,
              onChange: function (event) { setField(key, event.target.value) }
            })
          }
          return h('div', { className: 'oke-field', key: key },
            h('label', { className: 'oke-field-label', htmlFor: id }, t('field.' + key)),
            control
          )
        }

        var children = [
          h('div', { className: 'oke-settings-head', key: 'head' },
            h('h3', null, t('settings.title')),
            h('p', null, t('settings.description'))
          )
        ]

        if (error) {
          children.push(h('div', { className: 'oke-error', role: 'alert', key: 'error' },
            h('span', { className: 'oke-error-text' }, error),
            h(Btn, { label: t('error.retry'), onClick: function () { load() } })
          ))
        }

        if (!form && !error) {
          children.push(h('div', { className: 'oke-muted', key: 'loading' }, t('settings.loading')))
        }

        if (form) {
          children.push(h('div', { key: 'groups', className: 'oke-stack' },
            GROUPS.map(function (group) {
              return h('section', { className: 'oke-group', key: group.id },
                h('h4', { className: 'oke-group-title' }, t('group.' + group.id)),
                group.fields.map(renderField)
              )
            })
          ))

          children.push(h('div', { className: 'oke-footer', key: 'footer' },
            h(Btn, {
              label: saving ? t('settings.saving') : t('settings.save'),
              primary: true,
              disabled: saving,
              onClick: save
            }),
            notice ? h('span', { className: 'oke-msg', role: 'status' }, notice) : null
          ))

          children.push(h(EffectiveValues, { key: 'effective', snap: snap, t: t }))
        }

        return h('div', { className: 'oke-settings' }, children)
      }

      function EffectiveValues(props) {
        var settings = props.snap && props.snap.settings && typeof props.snap.settings === 'object'
          ? props.snap.settings
          : null
        if (!settings) return null
        var rows = FIELDS.filter(function (field) {
          return Object.prototype.hasOwnProperty.call(settings, field.key)
        }).map(function (field) {
          return h(InfoRow, {
            key: field.key,
            label: props.t('field.' + field.key),
            value: formatValue(settings[field.key], props.t)
          })
        })
        if (rows.length === 0) return null
        return h('section', { className: 'oke-group' },
          h('h4', { className: 'oke-group-title' }, props.t('settings.effective')),
          h('div', { className: 'oke-rows' }, rows)
        )
      }

      // ----------------------------------------------------------------- apply

      function apply(ctx) {
        var cleanups = []
        var disposed = false

        function addCleanup(fn) {
          if (typeof fn === 'function') cleanups.push(fn)
        }

        function dispose() {
          if (disposed) return
          disposed = true
          while (cleanups.length > 0) {
            try { cleanups.pop()() } catch (error) { /* keep disposing */ }
          }
        }

        function registry(name) {
          try {
            if (typeof ctx.get === 'function') return ctx.get(name)
          } catch (error) { /* service not mounted */ }
          return ctx[name]
        }

        var locale = registry('locale')
        if (locale && typeof locale.register === 'function' && typeof locale.bind === 'function') {
          localeSvc = locale
          ctx.effect(function () {
            var off = locale.register(NS, { zh: DICT.zh, en: DICT.en })
            addCleanup(off)
            return off
          })
        }

        var t = function (key, params) {
          if (localeSvc && typeof localeSvc.bind === 'function') {
            try { return localeSvc.bind(NS)(key, params) } catch (error) { /* fall through */ }
          }
          return fill(DICT.zh[key] || key, params)
        }

        ctx.effect(function () {
          var off = insertStyles(CSS)
          addCleanup(off)
          return off
        })

        // Optional integration: a host without better-sidebar must not crash.
        if (typeof ctx.inject === 'function') {
          ctx.inject(['betterSidebar'], function (scope) {
            var sidebar = null
            try {
              sidebar = typeof scope.get === 'function' ? scope.get('betterSidebar') : null
            } catch (error) { sidebar = null }
            if (!sidebar || typeof sidebar.registerTab !== 'function') return
            scope.effect(function () {
              var off = sidebar.registerTab({
                id: TAB_ID,
                title: function () { return t('panel.title') },
                description: function () { return t('panel.description') },
                order: 60,
                single: true,
                component: LibraryPanel
              })
              addCleanup(off)
              return off
            })
          })
        }

        // Settings page: lazily attached once the plugin-config slot exists.
        if (ctx.slots && typeof ctx.slots.inject === 'function' && typeof ctx.slots.register === 'function') {
          var slotOff = ctx.slots.inject('plugins.bundle.config', function () {
            return ctx.slots.register({
              name: 'plugins.bundle.config',
              key: 'dsh-obsidian-knowledge-evo',
              locale: NS
            }, SettingsPage)
          })
          addCleanup(slotOff)
        }

        ctx.effect(function () { return dispose })

        return dispose
      }

      return {
        inject: ['slots', 'locale'],
        apply: apply,
        // 纯函数调试出口：node:test 用假 loader 载入本文件后可以直接断言格式化/摘要逻辑。
        __test: {
          fill: fill,
          fmtEta: fmtEta,
          fmtRate: fmtRate,
          fmtRelative: fmtRelative,
          trendSummary: trendSummary,
          actionSummaryText: actionSummaryText
        }
      }
    }
  })
})()
