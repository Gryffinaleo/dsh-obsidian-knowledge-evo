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
      // 任何一次请求都不能无限期挂着：HTTP 不返回时按钮会永远停在"处理中"，
      // 用户会以为点击没反应。超时后抛错、清掉 pending，界面恢复可点。
      var POST_TIMEOUT_MS = 20000

      // The locale service is late-mounted relative to some renders; keep the
      // last one seen at apply time so components can bind without props.t.
      var localeSvc = null
      // 插件 ctx：设置页要用 ctx.get('uiWorkspace') 拿目录选择器（可能晚挂载，故每次点击时再查）。
      var pluginCtx = null
      /** 运行期查服务：apply 早期还没挂上的服务，在点击时再查一次。 */
      function lookupService(name) {
        if (!pluginCtx) return null
        try {
          if (typeof pluginCtx.get === 'function') return pluginCtx.get(name) || null
        } catch (error) { /* service not mounted */ }
        return pluginCtx[name] || null
      }
      // betterSidebar 服务（可选）：额度确认气泡出现时用它把「Obsidian 文献库」页切到前台。
      var sidebarSvc = null

      var DICT = {
        zh: {
          'panel.title': 'Obsidian 文献库',
          'panel.description': 'Obsidian 镜像笔记、OCR 队列与向量索引进度；这里的「暂停」只停自动同步。',
          'status.running': '运行中',
          'status.paused': '已暂停自动同步',
          'status.idle': '空闲',
          'status.stopped': '已停止',
          'status.waiting': '等待确认',
          'loading': '正在读取状态…',
          'error.load': '读取状态失败：{msg}',
          'error.retry': '重试',
          'kpi.docs': '已索引文献',
          'kpi.totalDocs': '全库文献',
          'kpi.pages': '页数',
          'kpi.chunks': '向量块',
          'kpi.size': '索引体积',
          'kpi.pendingDocs': '待 OCR 文献',
          'kpi.remainingDocs': '待处理文献',
          'kpi.indexedSub': '已索引 {n} 篇',
          'kpi.mirrorSub': '已镜像 {n} / 共 {total} 篇',
          'kpi.indexedRatio': '已索引 {n} / 共 {total} 篇',
          'kpi.mirrorRatio': '已镜像 {n} / 共 {total} 篇',
          'queue.title': '处理队列',
          'queue.remaining': '待处理',
          'queue.remainingValue': '{n} 篇',
          'queue.pendingOcr': '待 OCR',
          'queue.pendingOcrValue': '{docs} 篇 / {pages} 页',
          'queue.notIndexed': '尚未索引',
          'queue.notIndexedValue': '{n} 篇',
          'queue.eta': 'OCR 预计剩余',
          'queue.mirrorOk': '02Literature 已镜像 {n} / 共 {total} 篇',
          'queue.mirrorNoPdf': '{n} 篇条目没有可用 PDF，已跳过镜像',
          'queue.mirrorMissing': '02Literature 还没有笔记：{n} 篇待镜像 —— 点『开始/继续任务』后逐篇出现',
          'queue.totalLine': '全库 {total} 篇 · 已索引 {indexed}/{total} 篇 · 已镜像 {mirror}/{mirrorTotal} 篇',
          'ocr.title': 'OCR 进度',
          'ocr.pending': '待处理页',
          'ocr.done': '已完成页',
          'ocr.rate': '速率',
          'ocr.rate.lastPage': '最近一页耗时',
          'ocr.rate.runAvg': '本次运行平均',
          'ocr.eta': '预计剩余',
          'ocr.unknown': '未知',
          'ocr.notRunning': 'OCR 未在运行 —— 点『开始/继续任务』拉起',
          'ocr.live': '最近推进 {time} · 约 {rate} 页/小时',
          'ocr.liveUnknown': '最近推进 {time} · 速率未知',
          'progress.title': '当前文献',
          'progress.now': '正在处理',
          'progress.last': '上次停在',
          'progress.stopped': '已停止（可续跑）',
          'progress.stale': '上次运行被中断',
          'progress.paused': '已暂停',
          'progress.waiting': '等待确认',
          'progress.none': '还没有运行过索引',
          'progress.queue': '第 {i}/{n} 篇',
          'progress.queueTodo': '待办第 {j}/{m} 篇',
          'progress.scanned': '全库扫描 {i}/{n} 篇',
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
          'phase.supplement': '补充材料',
          'phase.skip': '跳过（无变化）',
          'phase.done': '已完成',
          'phase.stopped': '已停止',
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
          'act.sync': '同步',
          'act.index': '建索引',
          'act.pause': '暂停自动同步',
          'act.resume': '恢复自动同步',
          'act.stop': '停止当前任务',
          'act.start': '开始任务',
          'result.ok': '完成',
          'result.failed': '失败',
          'result.stopped': '已停止',
          'result.mirror': '镜像 {n} 篇',
          'result.skip': '无变化 {n}',
          'result.noPdf': '无 PDF 跳过 {n}',
          'result.fail': '失败 {n}',
          'result.backfill': '回填元数据 {n} 条',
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
          'action.pause': '暂停自动同步',
          'action.resume': '恢复自动同步',
          'action.sync': '立即同步',
          'action.index': '立即建索引',
          'action.stop': '停止当前任务',
          'action.start': '开始/继续任务',
          'action.stopping': '正在停止…',
          'action.working': '执行中…',
          'action.busy': '已有任务在跑，请稍后再试',
          'action.continue': '开始/继续任务',
          'pause.hint': '「暂停自动同步」只停 Zotero 变更触发的自动更新，不会中断正在跑的 OCR/向量化；要停当前任务用「停止当前任务」。',
          'settings.title': 'Obsidian 文献库参数',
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
          'vault.title': '知识库位置',
          'vault.hint': '插件在这里镜像 Zotero 文献、写入向量索引。换库请先「检测完整性」再保存；保存后重新加载插件（或重启 DSH）生效。填绝对路径，其它工作区也能用同一个库。',
          'vault.current': '当前生效库',
          'vault.source.config': '来自插件配置',
          'vault.source.settings-ui': '来自本插件设置',
          'vault.source.detected': '自动发现的库',
          'vault.source.env': '来自环境变量 DSH_KNOWLEDGE_VAULT',
          'vault.source.none': '尚未确定',
          'vault.pick': '选择目录…',
          'vault.check': '检测完整性',
          'vault.checking': '检测中…',
          'vault.save': '保存并应用',
          'vault.saving': '保存中…',
          'vault.empty': '请先填写或选择知识库目录。',
          'vault.pickUnavailable': '这个界面没有目录选择器，请手动输入绝对路径。',
          'vault.checkFailedSave': '检测未通过，未保存：先按下面的错误项修正目录。',
          'vault.saveFailedChecks': '保存失败：目录未通过完整性检测。',
          'vault.restart': '已保存。重新加载插件（或重启 DSH）后会用新库初始化。',
          'vault.saved': '已是最新库路径，无需保存。',
          'vault.reportOk': '检测通过',
          'vault.reportFail': '检测未通过：{n} 项错误',
          'vault.reportWarn': '（另有 {n} 项提醒）',
          'vault.level.ok': '通过',
          'vault.level.warn': '提醒',
          'vault.level.error': '错误',
          'bib.line': '引用库 library.bib · {entries} 条 · 更新于 {at}',
          'bib.missing': '{n} 条 citekey 未匹配（检查 Better BibTeX）',
          'bib.none': '引用库：尚未导出（下次同步时自动生成 03Reference/library.bib）',
          'bib.failed': '引用库导出失败',
          'bib.noCitekey': '{n} 篇笔记无 citekey（装 Better BibTeX 后重建）',
          'cite.tool.title': '文献检索',
          'cite.tool.summary': '{query} · {count} 条命中 · {took}s',
          'cite.tool.empty': '没有命中，可换关键词再试。',
          'cite.tool.old': '本次检索没有结构化引用数据（旧会话/旧版本），文本结果见下方。',
          'cite.tool.openAll': '在侧边栏查看全部',
          'cite.tool.expand': '展开',
          'cite.tool.collapse': '收起',
          'cite.tab': '文献引用',
          'cite.expired': '这次检索已过期（插件重启或超出最近 20 次检索），请重新检索。',
          'cite.loading': '正在读取引用…',
          'cite.empty': '本次检索没有命中。',
          'cite.summary': '检索「{query}」· {count} 条命中 · {took}s',
          'cite.rank': '#{n}',
          'cite.page': 'p.{page}',
          'cite.copyPath': '复制笔记路径',
          'cite.copied': '已复制',
          'cite.note': '笔记：{path}',
          'cite.noPath': '（这条命中没有关联笔记路径）',
          'cite.selected': '当前引用',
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
          'field.figurePageFallback': '整页图兜底（慢）',
          'field.figureCaptions': '识别图注（慢）',
          'field.chunkChars': '分块字符数',
          'field.embedBatch': '嵌入批大小',
          'field.debounceMs': '变更防抖（毫秒）',
          'field.autoSyncOnStart': '启动时自动同步',
          'field.syncBib': '同步时导出 BibTeX（03Reference/library.bib）',
          'field.ocrProvider': 'OCR 后端',
          'field.mineruApiToken': 'MinerU Token',
          'field.mineruBaseUrl': 'MinerU API 地址',
          'field.mineruModel': 'MinerU 模型',
          'field.mineruLanguage': 'MinerU 语言包',
          'field.mineruScope': 'MinerU 解析范围',
          'field.mineruMaxPagesPerRequest': '单次请求页数',
          'field.mineruDailyPageLimit': '每日页数上限',
          'field.mineruPollIntervalMs': '轮询间隔（毫秒）',
          'field.mineruRequestTimeoutMs': '任务超时（毫秒）',
          'field.mineruDecisionTimeoutMs': '确认等待超时（毫秒）',
          'field.none': '（未设置）',
          'group.mineru': 'MinerU 在线解析',
          'mineru.groupHint': '纯在线调用 MinerU 云端 API，不会下载模型或在本机跑 MinerU。文件会上传到 MinerU；涉密材料建议改用本地 Ollama。',
          'mineru.provider.auto': '自动（有 Token 用 MinerU，否则 Ollama）',
          'mineru.provider.ollama': '仅本地 Ollama',
          'mineru.provider.mineru': '仅 MinerU',
          'mineru.model.vlm': 'vlm（推荐：公式/表格更准）',
          'mineru.model.pipeline': 'pipeline（轻量）',
          'mineru.scope.ocr-pages': '只解析缺文本页（省额度）',
          'mineru.scope.whole-document': '整篇解析（更完整）',
          'mineru.token.set': '已设置',
          'mineru.token.unset': '未设置',
          'mineru.token.placeholder': '粘贴 Token；留空保持不变',
          'mineru.token.clear': '清除 Token',
          'mineru.token.test': '测试 Token',
          'mineru.token.testing': '测试中…',
          'mineru.token.expires': '到期：{time}',
          'mineru.token.expiresEstimated': '到期：{time}（按 90 天有效期估算）',
          'mineru.token.expiryUnknown': '到期时间未知',
          'mineru.token.ttlHint': '官方 Token 有效期为 90 天；到期前请重新生成并在上方粘贴替换。',
          'mineru.token.testCost': '测试会提交 1 页演示 PDF，消耗 1 页额度。',
          'mineru.quota.title': 'MinerU 额度',
          'mineru.quota.today': '今日已用',
          'mineru.quota.remaining': '剩余',
          'mineru.quota.reset': '重置：{time}',
          'mineru.quota.off': '当前走本地 Ollama，未启用 MinerU',
          'mineru.quota.exhausted': '今日 MinerU 额度已用尽',
          'mineru.quota.waiting': '等待确认：是否改用本地 Ollama',
          'prompt.title': 'MinerU 需要确认',
          'prompt.useLocal': '是，用本地 Ollama 继续',
          'prompt.stop': '否，停止任务并暂停同步',
          'prompt.hint': '选“否”会停止当前任务并暂停自动同步；之后可在设置里永久切换 OCR 后端。',
          'prompt.titleFailed': 'MinerU 解析失败',
          'prompt.useLocalFailed': '是，改用本地 OCR 继续',
          'prompt.stopFailed': '否，保持空闲',
          'prompt.hintFailed': '选“是”会用本地 Ollama 把本篇未完成的页 OCR 完再建索引；选“否”不启动本地 OCR，任务保持空闲。',
          'prompt.detail': '本篇需要 {need} 页，今日剩余 {left} 页（上限 {limit} 页/天）',
          'prompt.detailUnlimited': '本篇需要 {need} 页，今日剩余 {left} 页（未设每日上限）',
          'phase.mineru:plan': 'MinerU 规划页段',
          'phase.mineru:upload': 'MinerU 上传',
          'phase.mineru:wait': 'MinerU 解析等待',
          'phase.mineru:collect': 'MinerU 收集结果',
          'phase.mineru:merge': 'MinerU 合并页码',
          'phase.mineru:decision': '等待确认'
        },
        en: {
          'panel.title': 'Obsidian library',
          'panel.description': 'Obsidian mirror notes, OCR queue and vector index progress; "Pause" here only pauses automatic sync.',
          'status.running': 'Running',
          'status.paused': 'Auto-sync paused',
          'status.idle': 'Idle',
          'status.stopped': 'Stopped',
          'status.waiting': 'Needs decision',
          'loading': 'Reading state…',
          'error.load': 'Failed to read state: {msg}',
          'error.retry': 'Retry',
          'kpi.docs': 'Indexed documents',
          'kpi.totalDocs': 'Library documents',
          'kpi.pages': 'Pages',
          'kpi.chunks': 'Vector chunks',
          'kpi.size': 'Index size',
          'kpi.pendingDocs': 'OCR-pending docs',
          'kpi.remainingDocs': 'Remaining documents',
          'kpi.indexedSub': '{n} indexed',
          'kpi.mirrorSub': '{n} mirrored / {total} total',
          'kpi.indexedRatio': '{n} / {total} indexed',
          'kpi.mirrorRatio': '{n} / {total} mirrored',
          'queue.title': 'Work queue',
          'queue.remaining': 'Remaining',
          'queue.remainingValue': '{n} docs',
          'queue.pendingOcr': 'Need OCR',
          'queue.pendingOcrValue': '{docs} docs / {pages} pages',
          'queue.notIndexed': 'Not indexed',
          'queue.notIndexedValue': '{n} docs',
          'queue.eta': 'OCR time left',
          'queue.mirrorOk': '02Literature has {n} / {total} mirrored notes',
          'queue.mirrorNoPdf': '{n} items have no usable PDF and are skipped (not pending)',
          'queue.mirrorMissing': '02Literature has no notes yet: {n} docs to mirror — click "Sync now" and they appear one by one',
          'queue.totalLine': '{total} total · {indexed}/{total} indexed · {mirror}/{mirrorTotal} mirrored',
          'queue.totalLine': '{total} docs · {indexed} indexed · {mirror} mirrored',
          'ocr.title': 'OCR progress',
          'ocr.pending': 'Pending pages',
          'ocr.done': 'Done pages',
          'ocr.rate': 'Rate',
          'ocr.rate.lastPage': 'Last page took',
          'ocr.rate.runAvg': 'Run average',
          'ocr.eta': 'Time left',
          'ocr.unknown': 'unknown',
          'ocr.notRunning': 'OCR is not running — click "Index now (catch up OCR)" to start it',
          'ocr.live': 'Last progress {time} · about {rate} pages/hour',
          'ocr.liveUnknown': 'Last progress {time} · rate unknown',
          'progress.title': 'Current document',
          'progress.now': 'Scanning',
          'progress.last': 'Stopped at',
          'progress.stopped': 'Stopped (resumable)',
          'progress.stale': 'Last run was interrupted',
          'progress.paused': 'Paused',
          'progress.waiting': 'Waiting for decision',
          'progress.none': 'No index run yet',
          'progress.queue': 'document {i}/{n}',
          'progress.queueTodo': 'queue {j}/{m}',
          'progress.scanned': 'library scan {i}/{n}',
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
          'phase.supplement': 'supplementary material',
          'phase.skip': 'skipped (unchanged)',
          'phase.done': 'done',
          'phase.stopped': 'stopped',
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
          'act.sync': 'Sync',
          'act.index': 'Index',
          'act.pause': 'Pause auto-sync',
          'act.resume': 'Resume auto-sync',
          'act.stop': 'Stop current task',
          'act.start': 'Start task',
          'result.ok': 'done',
          'result.failed': 'failed',
          'result.stopped': 'stopped',
          'result.mirror': 'mirrored {n}',
          'result.skip': 'unchanged {n}',
          'result.noPdf': 'skipped without PDF {n}',
          'result.fail': 'failed {n}',
          'result.backfill': 'metadata backfilled {n}',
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
          'action.pause': 'Pause auto-sync',
          'action.resume': 'Resume auto-sync',
          'action.sync': 'Sync now',
          'action.index': 'Index now',
          'action.stop': 'Stop current task',
          'action.start': 'Start / continue task',
          'action.stopping': 'Stopping…',
          'action.working': 'Working…',
          'action.busy': 'A task is already running, try again shortly',
          'action.continue': 'Continue indexing',
          'pause.hint': '"Pause auto-sync" only stops updates triggered by Zotero changes; a running OCR/embedding task is not interrupted. Use "Stop current task" for that.',
          'settings.title': 'Obsidian library settings',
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
          'vault.title': 'Knowledge base location',
          'vault.hint': 'The plugin mirrors Zotero literature and writes the vector index here. Run the integrity check before saving; reload the plugin (or restart DSH) to apply. Use an absolute path so every workspace uses the same vault.',
          'vault.current': 'Effective vault',
          'vault.source.config': 'from plugin config',
          'vault.source.settings-ui': 'from this settings page',
          'vault.source.detected': 'auto-detected vault',
          'vault.source.env': 'from DSH_KNOWLEDGE_VAULT',
          'vault.source.none': 'not determined',
          'vault.pick': 'Choose folder…',
          'vault.check': 'Check integrity',
          'vault.checking': 'Checking…',
          'vault.save': 'Save and apply',
          'vault.saving': 'Saving…',
          'vault.empty': 'Enter or choose a vault directory first.',
          'vault.pickUnavailable': 'No directory picker in this UI; type an absolute path.',
          'vault.checkFailedSave': 'Check failed; not saved. Fix the errors below first.',
          'vault.saveFailedChecks': 'Save failed: the directory did not pass the integrity check.',
          'vault.restart': 'Saved. Reload the plugin (or restart DSH) to initialize with the new vault.',
          'vault.saved': 'Already the current vault; nothing to save.',
          'vault.reportOk': 'Check passed',
          'vault.reportFail': 'Check failed: {n} error(s)',
          'vault.reportWarn': '({n} warning(s))',
          'vault.level.ok': 'OK',
          'vault.level.warn': 'Warn',
          'vault.level.error': 'Error',
          'bib.line': 'Reference library library.bib · {entries} entries · updated {at}',
          'bib.missing': '{n} citekeys unmatched (check Better BibTeX)',
          'bib.none': 'Reference library: not exported yet (03Reference/library.bib appears on the next sync)',
          'bib.failed': 'Reference export failed',
          'bib.noCitekey': '{n} notes have no citekey (install Better BibTeX)',
          'cite.tool.title': 'Literature search',
          'cite.tool.summary': '{query} · {count} hits · {took}s',
          'cite.tool.empty': 'No hits; try another query.',
          'cite.tool.old': 'This call has no structured citation data (old session/version); the text result is below.',
          'cite.tool.openAll': 'Open all in sidebar',
          'cite.tool.expand': 'Expand',
          'cite.tool.collapse': 'Collapse',
          'cite.tab': 'Citations',
          'cite.expired': 'This search has expired (plugin reloaded or beyond the last 20 searches). Search again.',
          'cite.loading': 'Loading citations…',
          'cite.empty': 'No hits in this search.',
          'cite.summary': '“{query}” · {count} hits · {took}s',
          'cite.rank': '#{n}',
          'cite.page': 'p.{page}',
          'cite.copyPath': 'Copy note path',
          'cite.copied': 'Copied',
          'cite.note': 'Note: {path}',
          'cite.noPath': '(this hit has no note path)',
          'cite.selected': 'Selected citation',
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
          'field.figurePageFallback': 'Full-page figure fallback (slow)',
          'field.figureCaptions': 'Figure captions (slow)',
          'field.chunkChars': 'Chunk characters',
          'field.embedBatch': 'Embedding batch',
          'field.debounceMs': 'Change debounce (ms)',
          'field.autoSyncOnStart': 'Sync on start',
          'field.syncBib': 'Export BibTeX during sync (03Reference/library.bib)',
          'field.ocrProvider': 'OCR backend',
          'field.mineruApiToken': 'MinerU token',
          'field.mineruBaseUrl': 'MinerU API base URL',
          'field.mineruModel': 'MinerU model',
          'field.mineruLanguage': 'MinerU language',
          'field.mineruScope': 'MinerU scope',
          'field.mineruMaxPagesPerRequest': 'Pages per request',
          'field.mineruDailyPageLimit': 'Daily page limit',
          'field.mineruPollIntervalMs': 'Poll interval (ms)',
          'field.mineruRequestTimeoutMs': 'Task timeout (ms)',
          'field.mineruDecisionTimeoutMs': 'Decision timeout (ms)',
          'field.none': '(not set)',
          'group.mineru': 'MinerU online parsing',
          'mineru.groupHint': 'Calls MinerU cloud API only — no model download, no local MinerU inference. Files are uploaded to MinerU; use local Ollama for confidential material.',
          'mineru.provider.auto': 'Auto (MinerU when token set, else Ollama)',
          'mineru.provider.ollama': 'Local Ollama only',
          'mineru.provider.mineru': 'MinerU only',
          'mineru.model.vlm': 'vlm (recommended: formulas/tables)',
          'mineru.model.pipeline': 'pipeline (lighter)',
          'mineru.scope.ocr-pages': 'Missing-text pages only (quota-saving)',
          'mineru.scope.whole-document': 'Whole document',
          'mineru.token.set': 'configured',
          'mineru.token.unset': 'not configured',
          'mineru.token.placeholder': 'Paste token; leave blank to keep current',
          'mineru.token.clear': 'Clear token',
          'mineru.token.test': 'Test token',
          'mineru.token.testing': 'Testing…',
          'mineru.token.expires': 'Expires: {time}',
          'mineru.token.expiresEstimated': 'Expires: {time} (estimated from the 90-day TTL)',
          'mineru.token.expiryUnknown': 'expiry unknown',
          'mineru.token.ttlHint': 'Official tokens are valid for 90 days; regenerate one before expiry and paste it above.',
          'mineru.token.testCost': 'Testing submits the official 1-page demo PDF and consumes 1 page of quota.',
          'mineru.quota.title': 'MinerU quota',
          'mineru.quota.today': 'Used today',
          'mineru.quota.remaining': 'Remaining',
          'mineru.quota.reset': 'Resets: {time}',
          'mineru.quota.off': 'Using local Ollama; MinerU is off',
          'mineru.quota.exhausted': 'MinerU quota exhausted for today',
          'mineru.quota.waiting': 'Waiting for confirmation: switch to local Ollama?',
          'prompt.title': 'MinerU needs a decision',
          'prompt.useLocal': 'Yes, continue with local Ollama',
          'prompt.stop': 'No, stop task and pause sync',
          'prompt.hint': 'Choosing No stops the current task and pauses automatic sync. You can change the OCR backend permanently in settings.',
          'prompt.titleFailed': 'MinerU parsing failed',
          'prompt.useLocalFailed': 'Yes, continue with local OCR',
          'prompt.stopFailed': 'No, stay idle',
          'prompt.hintFailed': 'Yes uses local Ollama to OCR the unfinished pages of this document, then indexes it. No starts no local OCR and leaves the task idle.',
          'prompt.detail': 'This document needs {need} pages; {left} pages left today (limit {limit}/day).',
          'prompt.detailUnlimited': 'This document needs {need} pages; {left} pages left today (no daily limit).',
          'phase.mineru:plan': 'MinerU planning pages',
          'phase.mineru:upload': 'MinerU uploading',
          'phase.mineru:wait': 'MinerU waiting',
          'phase.mineru:collect': 'MinerU collecting',
          'phase.mineru:merge': 'MinerU merging pages',
          'phase.mineru:decision': 'waiting for decision'
        }
      }

      var CSS = [
        '.oke-panel{position:relative;box-sizing:border-box;display:flex;flex-direction:column;gap:10px;height:100%;overflow-y:auto;padding:12px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:12px;line-height:1.5}',
        '.oke-head{display:flex;align-items:center;gap:8px;min-width:0}',
        '.oke-title{margin:0;flex:1;min-width:0;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.oke-pill{display:inline-flex;align-items:center;gap:5px;flex:none;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:1px 8px;font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2)}',
        '.oke-pill .oke-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-secondary)}',
        '.oke-pill-running{color:var(--dsw-alias-state-success-primary)}',
        '.oke-pill-running .oke-dot{background:var(--dsw-alias-state-success-primary)}',
        '.oke-pill-paused{color:var(--dsw-alias-state-warn-primary)}',
        '.oke-pill-paused .oke-dot{background:var(--dsw-alias-state-warn-primary)}',
        '.oke-pill-stopped{color:var(--dsw-alias-state-warn-primary)}',
        '.oke-pill-stopped .oke-dot{background:var(--dsw-alias-state-warn-primary)}',
        '.oke-pill-waiting{color:var(--dsw-alias-state-warn-primary)}',
        '.oke-pill-waiting .oke-dot{background:var(--dsw-alias-state-warn-primary)}',
        '.oke-modal-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.38);display:flex;align-items:center;justify-content:center;padding:18px;z-index:60}',
        // 内联确认卡：不用 fixed 遮罩，避免宿主层级/指针事件导致"按钮点不动 + 聊天被盖住"。
        '.oke-prompt{box-sizing:border-box;display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsw-alias-state-warn-primary);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:12px}',
        '.oke-prompt-title{font-size:13px;font-weight:600}',
        '.oke-modal{box-sizing:border-box;width:min(360px,92vw);display:flex;flex-direction:column;gap:9px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);padding:14px;box-shadow:0 12px 40px rgba(0,0,0,.35)}',
        '.oke-modal-title{font-size:13px;font-weight:600}',
        '.oke-modal-text{font-size:12px;line-height:1.55;overflow-wrap:anywhere}',
        '.oke-modal-hint{font-size:11px;color:var(--dsw-alias-label-secondary);line-height:1.5}',
        '.oke-modal-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:2px}',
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
        '.oke-footer{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
        '.oke-checklist{list-style:none;margin:2px 0 0;padding:0;display:flex;flex-direction:column;gap:3px}',
        '.oke-check{display:flex;gap:6px;align-items:flex-start;font-size:11px;line-height:1.5}',
        '.oke-check-tag{flex:none;min-width:30px;border-radius:4px;padding:0 4px;text-align:center;font-size:10px;background:var(--dsw-alias-bg-layer-2)}',
        '.oke-check-ok .oke-check-tag{color:var(--dsw-alias-state-success-primary)}',
        '.oke-check-warn .oke-check-tag{color:var(--dsw-alias-label-secondary)}',
        '.oke-check-error .oke-check-tag{color:var(--dsw-alias-state-error-primary)}',
        '.oke-check-label{flex:none;color:var(--dsw-alias-label-secondary)}',
        '.oke-check-detail{min-width:0;overflow-wrap:anywhere}',
        '.oke-cite-card{display:flex;flex-direction:column;gap:3px;text-align:left;font:inherit;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:8px 10px;cursor:pointer;transition:border-color .15s ease,box-shadow .15s ease}',
        '.oke-cite-card:hover{border-color:var(--dsw-alias-brand-primary);box-shadow:0 4px 14px rgba(0,0,0,.18)}',
        '.oke-cite-card[data-selected="true"]{border-color:var(--dsw-alias-brand-primary)}',
        '.oke-cite-head{display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}',
        '.oke-cite-chip{flex:none;font-size:10px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-radius:4px;padding:1px 5px}',
        '.oke-cite-title{min-width:0;flex:1;font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.oke-cite-page{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
        '.oke-cite-snippet{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
        '.oke-cite-foot{font-size:10px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.oke-cite-list{display:flex;flex-direction:column;gap:6px;margin-top:2px}',
        '.oke-cite-tool{display:flex;flex-direction:column;gap:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:10px;padding:8px 10px}',
        '.oke-cite-tool-head{display:flex;align-items:center;gap:8px;min-width:0;cursor:pointer;flex-wrap:wrap}',
        '.oke-cite-tool-title{font-size:12px;font-weight:600;flex:none}',
        '.oke-cite-tool-summary{font-size:11px;color:var(--dsw-alias-label-secondary);min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.oke-cite-tool-body{display:flex;flex-direction:column;gap:6px}',
        '.oke-cite-quote{margin:0;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-markdown-code-block);font-size:11px;line-height:1.6;color:var(--dsw-alias-label-primary);white-space:pre-wrap;overflow-wrap:anywhere;max-height:200px;overflow:auto;user-select:text}',
        '.oke-cite-meta{display:flex;flex-direction:column;gap:2px;font-size:11px;color:var(--dsw-alias-label-secondary)}',
        '.oke-cite-path{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}'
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

      /** Token 到期：JWT 精确值 or 保存时间 + 90 天的估算值，文案要区分。 */
      function fmtTokenExpiry(at, estimated, t) {
        if (!at) return t('mineru.token.expiryUnknown')
        return fill(t(estimated ? 'mineru.token.expiresEstimated' : 'mineru.token.expires'), { time: fmtTime(at, t) })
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
          if (has('skippedNoPdf') && num(summary.skippedNoPdf) > 0) {
            parts.push(fill(t('result.noPdf'), { n: fmtNum(summary.skippedNoPdf) }))
          }
          if (has('backfilled') && num(summary.backfilled) > 0) {
            parts.push(fill(t('result.backfill'), { n: fmtNum(summary.backfilled) }))
          }
        } else {
          if (has('queueTotal') && num(summary.queueTotal) > 0) {
            parts.push(fill(t('result.processed'), { n: fmtNum(summary.processed) }) + ' / ' + fmtNum(summary.queueTotal))
          } else if (has('processed')) {
            parts.push(fill(t('result.processed'), { n: fmtNum(summary.processed) }))
          }
          if (has('chunks')) parts.push(fill(t('result.chunks'), { n: fmtNum(summary.chunks) }))
        }
        if (summary.stopped === true) parts.push(t('result.stopped'))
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
        var controller = typeof AbortController === 'function' ? new AbortController() : null
        var timer = setTimeout(function () {
          try { if (controller) controller.abort() } catch (error) { /* 已结束 */ }
        }, POST_TIMEOUT_MS)
        var init = {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body || {}),
          ...(controller ? { signal: controller.signal } : {})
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
        }).then(function (value) {
          clearTimeout(timer)
          return value
        }, function (cause) {
          clearTimeout(timer)
          if (cause && cause.name === 'AbortError') {
            throw new Error('请求超时（' + Math.round(POST_TIMEOUT_MS / 1000) + ' 秒无响应）')
          }
          throw cause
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
        if (snapshot.prompt) return 'waiting'
        if (state.paused === true) return 'paused'
        if (snapshot.busy) return 'running'
        if (snapshot.ocr && snapshot.ocr.running === true) return 'running'
        if (snapshot.progress && snapshot.progress.state === 'running') return 'running'
        if (snapshot.progress && snapshot.progress.state === 'waiting-user') return 'waiting'
        if (snapshot.progress && (snapshot.progress.state === 'stopped' || snapshot.progress.state === 'paused')) return 'stopped'
        return 'idle'
      }

      /**
       * MinerU 额度/Token 确认气泡（模态框）。两个出口：
       *  - 是：本次任务临时改用本地 Ollama 继续；
       *  - 否：停止当前任务并暂停自动同步。
       * 没有"关闭"按钮：必须选一个，避免任务无声卡住。
       */
      /**
       * MinerU 额度/Token 确认卡。
       *
       * 刻意做成**面板内联卡片**而不是全屏遮罩弹窗：之前用 position:fixed 的
       * backdrop 时，出现"按钮点了没反应、整个应用被盖住回不到聊天"的锁死问题
       * （宿主侧层级/指针事件一叠加就会这样）。内联卡片永远不挡聊天界面，
       * 就算宿主请求失败，用户也还能继续用 DSH、手动关掉页签。
       */
      function PromptCard(props) {
        var t = props.t
        var prompt = props.prompt || {}
        var busy = props.pending !== null
        // kind=failed：MinerU 解析失败；kind=quota/token：额度/凭据问题。
        var failed = prompt.kind === 'failed'
        // 只有额度/Token 场景才显示"今日剩余多少页"；解析失败不是额度问题，
        // 显示出来反而会误导（旧版这里是"上限 0 页/天"）。
        var hasLimit = num(prompt.dailyLimit) > 0
        var detail = !failed && num(prompt.pagesNeeded) > 0
          ? fill(t(hasLimit ? 'prompt.detail' : 'prompt.detailUnlimited'), {
            need: fmtNum(prompt.pagesNeeded),
            left: fmtNum(prompt.pagesRemaining),
            limit: fmtNum(prompt.dailyLimit)
          })
          : ''
        return h('section', { className: 'oke-prompt', role: 'alert' },
          h('div', { className: 'oke-prompt-title' }, t(failed ? 'prompt.titleFailed' : 'prompt.title')),
          h('div', { className: 'oke-modal-text' }, String(prompt.message || '')),
          detail ? h('div', { className: 'oke-modal-hint' }, detail) : null,
          h('div', { className: 'oke-modal-hint' }, t(failed ? 'prompt.hintFailed' : 'prompt.hint')),
          busy ? h('div', { className: 'oke-modal-hint' }, t('action.working')) : null,
          h('div', { className: 'oke-modal-actions' },
            h(Btn, {
              primary: true,
              label: busy ? t('action.working') : t(failed ? 'prompt.useLocalFailed' : 'prompt.useLocal'),
              disabled: busy,
              onClick: function () { props.onUseLocal() }
            }),
            h(Btn, {
              label: busy ? t('action.working') : t(failed ? 'prompt.stopFailed' : 'prompt.stop'),
              disabled: busy,
              onClick: function () { props.onStop() }
            })
          )
        )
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
        // 点了「停止当前任务」之后，按钮必须一直显示「正在停止…」，
        // 直到 busy 与 progress 都确认任务真的结束，才允许变成「开始/继续任务」。
        var stoppingPair = useState(false)
        var stopping = stoppingPair[0]
        var setStopping = stoppingPair[1]
        var noncePair = useState(0)
        var nonce = noncePair[0]
        var setNonce = noncePair[1]
        var aliveRef = useRef(true)
        var alertedRef = useRef(null)
        // 已经回答过、但服务端快照还没刷新的那个气泡（按 at 记）。
        // 点完按钮先本地收起卡片，不能等 POST/轮询回来才消失。
        var answeredPair = useState('')
        var answeredAt = answeredPair[0]
        var setAnsweredAt = answeredPair[1]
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

        var runAction = function (action, extra, onError) {
          if (pending !== null) return
          setPending(action)
          setMessage(null)
          setError(null)
          var body = Object.assign({ action: action }, extra || {})
          post('act', body).then(function (value) {
            if (!aliveRef.current) return
            setPending(null)
            setMessage(value && value.message ? String(value.message) : t('action.working'))
            return post('state', {}).then(function (next) {
              if (aliveRef.current) setSnap(next)
            }).catch(function () { /* the next poll retries */ })
          }).catch(function (cause) {
            if (!aliveRef.current) return
            setPending(null)
            if (action === 'stop') setStopping(false)
            if (typeof onError === 'function') onError()
            setError(readableError(cause))
          })
        }

        // 回答 MinerU 气泡：先本地收起卡片，再发请求；失败才把它放回来。
        var answerPrompt = function (useLocalOcr) {
          if (!snap || !snap.prompt) return
          var at = String(snap.prompt.at || 'pending')
          setAnsweredAt(at)
          runAction('mineruFallback', { useLocalOcr: useLocalOcr }, function () {
            setAnsweredAt('')
          })
        }

        // 额度/Token 确认：气泡出现时把「Obsidian 文献库」页切到前台，避免用户看不到。
        var promptAt = snap && snap.prompt ? String(snap.prompt.at || 'pending') : ''
        useEffect(function () {
          if (!promptAt) return
          if (alertedRef.current === promptAt) return
          alertedRef.current = promptAt
          try {
            if (sidebarSvc && typeof sidebarSvc.openTab === 'function') sidebarSvc.openTab({ type: TAB_ID })
          } catch (error) { /* 面板可能已关闭；气泡仍在，下次打开可见 */ }
        }, [promptAt])

        // 停止请求发出后，等"所有相关任务真的没了"再解锁按钮：
        // busy 为空且 progress 不再是 running/waiting-user 才算停完。
        useEffect(function () {
          if (!stopping || !snap) return
          var busyNow = snap.busy === 'index' || snap.busy === 'sync'
          var progState = snap.progress && snap.progress.state ? String(snap.progress.state) : ''
          var active = busyNow || progState === 'running' || progState === 'waiting-user'
          if (!active) setStopping(false)
        }, [snap, stopping])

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

        // 额度/Token 确认：内联卡片，放在面板最上面，绝不遮挡聊天界面。
        // answeredAt 命中时说明用户已经点过答案、只是快照还没刷新：先收起卡片，
        // 避免出现"点了按钮卡片却一直不动"的假死观感。
        if (snap && snap.prompt && answeredAt !== String(snap.prompt.at || 'pending')) {
          children.push(h(PromptCard, {
            key: 'prompt-card',
            t: t,
            prompt: snap.prompt,
            pending: pending,
            onUseLocal: function () { answerPrompt(true) },
            onStop: function () { answerPrompt(false) }
          }))
        }

        if (snap) children.push(h(PanelBody, { key: 'body', snap: snap, t: t, onRetry: runAction }))

        // 首次渲染 snap 还是 null：这里任何 snap.xxx 都必须先挡掉，否则整块面板
        // 会在 betterSidebar 里抛 "Cannot read properties of null"。
        var hasSnap = snap !== null && snap !== undefined
        var progState = hasSnap && snap.progress ? String(snap.progress.state || '') : ''
        // 任务是否还活着：busy 或进度在跑/等确认都算。不能用 pending 参与判断，
        // 否则点「停止」的 HTTP 一返回，按钮就会提前从"正在停止"变回"开始"。
        var taskActive = hasSnap && (snap.busy === 'index' || snap.busy === 'sync'
          || progState === 'running' || progState === 'waiting-user')
        var syncPaused = hasSnap && snap.state && snap.state.paused === true
        // 开始/继续 = 一个动作把两件事都做完：先同步补镜像，再继续建索引。
        // 这样关机期间新加的文献也会被带进来，不需要用户先分别点同步。
        var startTask = function () {
          if (!hasSnap) return
          runAction('start')
        }
        children.push(h('div', { className: 'oke-actions', key: 'actions' },
          h(Btn, {
            label: pending === 'pause' || pending === 'resume' ? t('action.working')
              : (syncPaused ? t('action.resume') : t('action.pause')),
            disabled: !snap || pending !== null,
            onClick: function () { runAction(syncPaused ? 'resume' : 'pause') }
          }),
          h(Btn, {
            // 停止请求发出后，必须等 busy 与 progress 都清空才切回「开始/继续任务」。
            label: stopping || pending === 'stop' ? t('action.stopping')
              : (taskActive ? t('action.stop') : t('action.start')),
            primary: !taskActive && !stopping && pending === null,
            disabled: !snap || pending !== null || stopping,
            onClick: function () {
              if (taskActive) {
                setStopping(true)
                runAction('stop')
              } else {
                startTask()
              }
            }
          })
        ))

        // 「暂停」只停自动同步：这句常驻在按钮下方，消除歧义。
        children.push(h('div', { className: 'oke-muted', key: 'pausehint' }, t('pause.hint')))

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
        var queue = snap.queue || {}
        var trend = Array.isArray(snap.trend) ? snap.trend : []
        var done = num(ocr.donePages)
        var pendingPages = num(ocr.pendingPages)
        var total = done + pendingPages
        var percent = total > 0 ? Math.round((done / total) * 100) : 0

        var kpis = h('div', { className: 'oke-kpis' },
          h(Kpi, {
            label: t('kpi.totalDocs'),
            value: fmtNum(queue.totalDocs),
            sub: fill(t('kpi.mirrorRatio'), { n: fmtNum(queue.mirrorDocs), total: fmtNum(queue.mirrorTotal || queue.totalDocs) })
          }),
          h(Kpi, {
            label: t('kpi.docs'),
            value: fmtNum(index.docs),
            sub: num(queue.totalDocs) > 0
              ? fill(t('kpi.indexedRatio'), { n: fmtNum(queue.indexedDocs), total: fmtNum(queue.totalDocs) })
              : (num(queue.remainingDocs) > 0 ? fill(t('kpi.remainingDocs'), { n: fmtNum(queue.remainingDocs) }) : null)
          }),
          h(Kpi, { label: t('kpi.chunks'), value: fmtNum(index.count) }),
          h(Kpi, { label: t('kpi.size'), value: fmtMb(index.mb) })
        )

        // 引用库（BibTeX）：同步时从 Zotero 导出到 03Reference/library.bib。
        var bibInfo = snap.bib && typeof snap.bib === 'object' ? snap.bib : null
        var bibText = bibInfo
          ? (bibInfo.ok === false
            ? t('bib.failed') + '：' + String(bibInfo.error || bibInfo.skipped || '')
            : fill(t('bib.line'), {
              entries: fmtNum(bibInfo.entries),
              at: String(bibInfo.updatedAt || '').slice(0, 16).replace('T', ' ')
            }) + (num(bibInfo.missingCites) > 0 ? ' · ' + fill(t('bib.missing'), { n: fmtNum(bibInfo.missingCites) }) : '')
              + (num(bibInfo.notesWithoutCitekey) > 0 ? ' · ' + fill(t('bib.noCitekey'), { n: fmtNum(bibInfo.notesWithoutCitekey) }) : ''))
          : t('bib.none')

        // 队列：全库/已索引/待处理/待 OCR/未镜像，这组数回答"还剩多少篇要做"。
        var queueSection = h('section', { className: 'oke-section' },
          h('h3', { className: 'oke-section-title' },
            h('span', null, t('queue.title')),
            h('b', null, fill(t('queue.totalLine'), {
              total: fmtNum(queue.totalDocs),
              indexed: fmtNum(queue.indexedDocs),
              mirror: fmtNum(queue.mirrorDocs),
              mirrorTotal: fmtNum(queue.mirrorTotal || queue.totalDocs)
            }))
          ),
          h('div', { className: 'oke-rows' },
            h(InfoRow, { label: t('queue.remaining'), value: fill(t('queue.remainingValue'), { n: fmtNum(queue.remainingDocs) }) }),
            num(queue.pendingOcrPages) > 0
              ? h(InfoRow, { label: t('queue.pendingOcr'), value: fill(t('queue.pendingOcrValue'), { docs: fmtNum(queue.pendingOcrDocs), pages: fmtNum(queue.pendingOcrPages) }) })
              : null,
            h(InfoRow, { label: t('queue.notIndexed'), value: fill(t('queue.notIndexedValue'), { n: fmtNum(queue.notIndexedDocs) }) }),
            num(queue.pendingOcrPages) > 0
              ? h(InfoRow, { label: t('queue.eta'), value: fmtEta(queue.etaHours, t) })
              : null
          ),
          num(queue.mirrorMissing) > 0
            ? h('div', { className: 'oke-warn', role: 'status' }, fill(t('queue.mirrorMissing'), { n: fmtNum(queue.mirrorMissing) }))
            : (num(queue.mirrorDocs) > 0 ? h('div', { className: 'oke-hint' }, fill(t('queue.mirrorOk'), { n: fmtNum(queue.mirrorDocs), total: fmtNum(queue.mirrorTotal || queue.totalDocs) })) : null),
          num(queue.mirrorNoPdf) > 0
            ? h('div', { className: 'oke-hint' }, fill(t('queue.mirrorNoPdf'), { n: fmtNum(queue.mirrorNoPdf) }))
            : null,
          h('div', { className: bibInfo && bibInfo.ok === false ? 'oke-warn' : 'oke-hint' }, bibText)
        )

        // MinerU 额度：今日已用/上限/剩余/重置；额度不足或 Token 问题时在下方给醒目提示。
        var mineru = snap.mineru && typeof snap.mineru === 'object' ? snap.mineru : {}
        var mineruSection = null
        if (mineru.tokenSet || mineru.enabled || mineru.waiting || num(mineru.pagesToday) > 0) {
          var mineruPercent = num(mineru.dailyPageLimit) > 0
            ? Math.min(100, Math.round((num(mineru.pagesToday) / num(mineru.dailyPageLimit)) * 100))
            : 0
          mineruSection = h('section', { className: 'oke-section' },
            h('h3', { className: 'oke-section-title' },
              h('span', null, t('mineru.quota.title')),
              h('b', null, mineru.enabled ? String(mineru.provider || '') : t('mineru.quota.off'))
            ),
            h('div', { className: 'oke-bar' },
              h('div', { className: 'oke-bar-fill', style: { width: mineruPercent + '%' } })),
            h('div', { className: 'oke-bar-meta' },
              h('span', null, t('mineru.quota.today') + ' ' + fmtNum(mineru.pagesToday) + '/' + fmtNum(mineru.dailyPageLimit)),
              h('span', null, t('mineru.quota.remaining') + ' ' + fmtNum(mineru.remainingPages))
            ),
            h('div', { className: 'oke-rows' },
              h(InfoRow, { label: t('mineru.quota.reset'), value: fmtTime(mineru.resetAt, t) })
            ),
            mineru.tokenSet
              ? h('div', { className: 'oke-hint' }, fmtTokenExpiry(mineru.tokenExpiresAt, mineru.tokenExpiresEstimated, t))
              : null,
            mineru.exhausted ? h('div', { className: 'oke-warn' }, t('mineru.quota.exhausted')) : null,
            mineru.waiting ? h('div', { className: 'oke-warn' }, t('mineru.quota.waiting')) : null
          )
        }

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
            : prog.state === 'waiting-user' ? t('progress.waiting')
              : prog.state === 'stopped' ? t('progress.stopped')
                : prog.state === 'paused' ? t('progress.paused')
                  : (prog.state === 'stale' ? t('progress.stale') : t('progress.last'))
          // 两个口径分开显示：本轮扫描位置（含会秒跳过的）与真实待办位置（不含跳过）。
          var scanText = num(prog.docTotal) > 0
            ? fill(t('progress.scanned'), { i: fmtNum(prog.docIndex), n: fmtNum(prog.docTotal) })
            : ''
          var queueText = num(prog.queueTotal) > 0
            ? fill(t('progress.queueTodo'), { j: fmtNum(prog.queueIndex), m: fmtNum(prog.queueTotal) })
            : (num(prog.docTotal) > 0 ? fill(t('progress.queue'), { i: fmtNum(prog.docIndex), n: fmtNum(prog.docTotal) }) : '')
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
            h('div', { className: 'oke-progress-note' }, [queueText, scanText, phaseText].filter(Boolean).join(' · ')),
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

        // OCR 只对这一批扫描页有意义：没有待 OCR、也没做过 OCR 时整块隐藏，
        // 把侧边栏空间留给队列/当前任务等真正需要看的内容。
        var ocrHasWork = pendingPages > 0 || done > 0
        var ocrSection = null
        if (ocrHasWork) {
          ocrSection = h('section', { className: 'oke-section' },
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
              h(InfoRow, {
                label: t(ocr.rateSource === 'last-page' ? 'ocr.rate.lastPage' : (ocr.rateSource === 'run-average' ? 'ocr.rate.runAvg' : 'ocr.rate')),
                value: fmtRate(ocr.secPerPage, t)
              }),
              h(InfoRow, { label: t('ocr.eta'), value: fmtEta(ocr.etaHours, t) })
            ),
            ocrNote
          )
        }

        var trendSection = ocrHasWork && trend.length
          ? h('section', { className: 'oke-section' },
            h('h3', { className: 'oke-section-title' },
              h('span', null, t('trend.title')),
              h('b', null, t('trend.legend', { n: trend.length }))
            ),
            h(Spark, { trend: trend, pick: 'ocrPages', t: t, label: t('trend.title') })
          )
          : null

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
          kpis, busy, queueSection, mineruSection, progressSection, ocrSection, trendSection, actionSection, recentSection, diagSection)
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
            { key: 'figurePageFallback', type: 'bool' },
            { key: 'figureCaptions', type: 'bool' },
            { key: 'chunkChars', type: 'int' },
            { key: 'embedBatch', type: 'int' }
          ]
        },
        {
          id: 'sync',
          fields: [
            { key: 'debounceMs', type: 'int' },
            { key: 'autoSyncOnStart', type: 'bool' },
            { key: 'syncBib', type: 'bool' }
          ]
        },
        {
          id: 'mineru',
          fields: [
            { key: 'ocrProvider', type: 'select', optionGroup: 'mineru.provider', options: ['auto', 'ollama', 'mineru'] },
            { key: 'mineruApiToken', type: 'password' },
            { key: 'mineruBaseUrl', type: 'text' },
            { key: 'mineruModel', type: 'select', optionGroup: 'mineru.model', options: ['vlm', 'pipeline'] },
            { key: 'mineruLanguage', type: 'text' },
            { key: 'mineruScope', type: 'select', optionGroup: 'mineru.scope', options: ['ocr-pages', 'whole-document'] },
            { key: 'mineruMaxPagesPerRequest', type: 'int' },
            { key: 'mineruDailyPageLimit', type: 'int' },
            { key: 'mineruPollIntervalMs', type: 'int' },
            { key: 'mineruRequestTimeoutMs', type: 'int' },
            { key: 'mineruDecisionTimeoutMs', type: 'int', min: 0 }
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
          if (field.type === 'password') {
            // 服务端从不回显密钥；表单里的 Token 永远是"新输入"，留空表示不改。
            out[field.key] = ''
            return
          }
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

      /** 完整性检测报告：逐项 ok / warn / error。 */
      function VaultReport(props) {
        var t = props.t
        var report = props.report
        if (!report || typeof report !== 'object') return null
        var checks = Array.isArray(report.checks) ? report.checks : []
        var summary = report.summary && typeof report.summary === 'object' ? report.summary : {}
        var head = report.ok === true
          ? t('vault.reportOk')
          : fill(t('vault.reportFail'), { n: num(summary.error) })
        var warnText = num(summary.warn) > 0 ? ' ' + fill(t('vault.reportWarn'), { n: num(summary.warn) }) : ''
        return h('div', { className: 'oke-stack' },
          h('div', { className: 'oke-hint' }, head + warnText),
          checks.length === 0 ? null : h('ul', { className: 'oke-checklist' },
            checks.map(function (item, index) {
              var level = item && (item.level === 'ok' || item.level === 'warn' || item.level === 'error') ? item.level : 'warn'
              return h('li', { key: item && item.id ? item.id + '-' + index : index, className: 'oke-check oke-check-' + level },
                h('span', { className: 'oke-check-tag' }, t('vault.level.' + level)),
                h('span', { className: 'oke-check-label' }, String(item && item.label ? item.label : '') + '：'),
                h('span', { className: 'oke-check-detail' }, String(item && item.detail ? item.detail : ''))
              )
            })
          )
        )
      }

      /**
       * 知识库位置：手动选择目录 + 完整性检测 + 保存。
       *
       * 「检测」走 host 的 vault-check（只读，不落盘）；「保存并应用」先检测、通过后写进
       * 当前库的 settings-ui.json；因为库路径只在插件加载时解析，保存后提示重新加载插件。
       */
      function VaultBlock(props) {
        var t = props.t
        var settings = props.snap && props.snap.settings && typeof props.snap.settings === 'object' ? props.snap.settings : {}
        var current = settings.vaultPath ? String(settings.vaultPath) : ''
        var source = settings.vaultPathSource ? String(settings.vaultPathSource) : 'none'
        var inputPair = useState(current)
        var input = inputPair[0]
        var setInput = inputPair[1]
        var reportPair = useState(null)
        var report = reportPair[0]
        var setReport = reportPair[1]
        var busyPair = useState('')
        var busy = busyPair[0]
        var setBusy = busyPair[1]
        var msgPair = useState(null)
        var msg = msgPair[0]
        var setMsg = msgPair[1]
        var errPair = useState(null)
        var error = errPair[0]
        var setError = errPair[1]
        var aliveRef = useRef(true)

        useEffect(function () {
          aliveRef.current = true
          return function () { aliveRef.current = false }
        }, [])
        useEffect(function () { setInput(current) }, [current])

        var check = function (path) {
          var target = String(path === undefined || path === null ? input : path).trim()
          if (!target) {
            setError(t('vault.empty'))
            return Promise.resolve(null)
          }
          setBusy('check')
          setError(null)
          setMsg(null)
          return post('vault-check', { path: target }).then(function (value) {
            if (!aliveRef.current) return null
            setBusy('')
            setReport(value || null)
            return value || null
          }).catch(function (cause) {
            if (!aliveRef.current) return null
            setBusy('')
            setError(readableError(cause))
            return null
          })
        }

        var pick = function () {
          var workspace = lookupService('uiWorkspace')
          if (workspace && typeof workspace.pickDirectory === 'function') {
            setError(null)
            setMsg(null)
            Promise.resolve(workspace.pickDirectory()).then(function (path) {
              if (!aliveRef.current || !path) return undefined
              var next = String(path)
              setInput(next)
              setReport(null)
              return check(next)
            }).catch(function (cause) {
              if (!aliveRef.current) return
              setError(readableError(cause))
            })
            return
          }
          // 退路：直接用 host 目录选择器的 client 服务（不同 DSH 版本暴露方式不同）。
          var picker = lookupService('directoryPicker')
          if (picker && typeof picker.pick === 'function') {
            setError(null)
            setMsg(null)
            Promise.resolve(picker.pick()).then(function (result) {
              if (!aliveRef.current) return undefined
              if (!result || result.ok !== true) {
                throw new Error(result && result.error ? String(result.error.message || result.error.code || '目录选择失败') : '目录选择已取消')
              }
              var next = String(result.value)
              setInput(next)
              setReport(null)
              return check(next)
            }).catch(function (cause) {
              if (!aliveRef.current) return
              setError(readableError(cause))
            })
            return
          }
          setError(t('vault.pickUnavailable'))
        }

        var save = function () {
          var target = String(input || '').trim()
          if (!target) {
            setError(t('vault.empty'))
            return
          }
          setBusy('save')
          setError(null)
          setMsg(null)
          post('vault-check', { path: target }).then(function (value) {
            if (!aliveRef.current) return null
            setReport(value || null)
            if (!value || value.ok !== true) {
              setBusy('')
              setError(t('vault.checkFailedSave'))
              return null
            }
            return post('vault-set', { path: target })
          }).then(function (result) {
            if (!aliveRef.current || !result) return
            setBusy('')
            if (result.report) setReport(result.report)
            if (result.saved === true) setMsg(result.restartRequired ? t('vault.restart') : t('vault.saved'))
            else setError(t('vault.saveFailedChecks'))
          }).catch(function (cause) {
            if (!aliveRef.current) return
            setBusy('')
            setError(readableError(cause))
          })
        }

        var sourceLabel = source === 'config' || source === 'settings-ui' || source === 'detected' || source === 'env'
          ? t('vault.source.' + source)
          : t('vault.source.none')
        var disabled = busy !== '' || savingHint()

        function savingHint() {
          return props.saving === true
        }

        return h('section', { className: 'oke-group', key: 'vault' },
          h('h4', { className: 'oke-group-title' }, t('vault.title')),
          h('p', { className: 'oke-hint' }, t('vault.hint')),
          h('div', { className: 'oke-field' },
            h('label', { className: 'oke-field-label', htmlFor: 'oke-field-vaultPath' }, t('field.vaultPath')),
            h('input', {
              id: 'oke-field-vaultPath',
              className: 'oke-input',
              type: 'text',
              value: input,
              spellCheck: false,
              onChange: function (event) { setInput(event.target.value) }
            }),
            h('div', { className: 'oke-hint' },
              t('vault.current') + '：' + (current || t('field.none')) + ' · ' + sourceLabel)
          ),
          h('div', { className: 'oke-row-inline' },
            h(Btn, { label: t('vault.pick'), onClick: pick, disabled: disabled }),
            h(Btn, { label: busy === 'check' ? t('vault.checking') : t('vault.check'), onClick: function () { check() }, disabled: disabled }),
            h(Btn, {
              label: busy === 'save' ? t('vault.saving') : t('vault.save'),
              primary: true,
              onClick: save,
              disabled: disabled || String(input || '').trim() === ''
            })
          ),
          error ? h('div', { className: 'oke-error', role: 'alert' },
            h('span', { className: 'oke-error-text' }, error)) : null,
          msg ? h('div', { className: 'oke-msg', role: 'status' }, msg) : null,
          h(VaultReport, { report: report, t: t })
        )
      }

      // ---------------------------------------------------- 文献引用（卡片/侧栏）

      /** 右侧栏「文献引用」标签的 id / 资源协议（与 host 契约无关，纯客户端）。 */
      var CITATION_TAB_ID = 'obsidian-knowledge-evo:citation'
      var CITATION_PROTOCOL = 'obsidian-citation'
      var CITATION_ADDRESS = 'dsh-resource://' + CITATION_PROTOCOL + '/'
      /** 聊天卡片点击 → 打开右侧栏；由 apply 里注入的服务填充（缺失时是空操作）。 */
      var citationOpenRef = { open: function () {} }
      /** 查询 scope 上的服务（apply 早/晚挂载都不报错）。 */
      function serviceOf(scope, name) {
        try {
          if (scope && typeof scope.get === 'function') return scope.get(name) || null
        } catch (error) { /* service not mounted */ }
        return null
      }

      /** searchId(+可选命中下标) → 右侧栏资源地址。 */
      function citationAddress(searchId, index) {
        var id = String(searchId === undefined || searchId === null ? '' : searchId).trim()
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return ''
        var base = CITATION_ADDRESS + 'search/' + encodeURIComponent(id)
        if (typeof index === 'number' && Number.isFinite(index) && index >= 0) return base + '/' + String(Math.floor(index))
        return base
      }

      /** 资源地址 → { searchId, index|null }；非法地址返回 null。 */
      function parseCitationAddress(address) {
        var text = String(address === undefined || address === null ? '' : address).trim()
        if (!text) return null
        var url
        try { url = new URL(text) } catch (error) { return null }
        if (url.protocol !== 'dsh-resource:' || url.hostname !== CITATION_PROTOCOL) return null
        var parts = url.pathname.split('/').filter(Boolean)
        if (parts.length < 2 || parts[0] !== 'search') return null
        var searchId = decodeURIComponent(parts[1])
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(searchId)) return null
        var index = parts.length > 2 && /^\d+$/.test(parts[2]) ? Number(parts[2]) : null
        return { searchId: searchId, index: index }
      }

      /** 笔记路径 → 卡片上显示的短标题（去掉目录与 .md）。 */
      function citationShortTitle(notePath) {
        var text = String(notePath === undefined || notePath === null ? '' : notePath).trim()
        if (!text) return ''
        var base = text.split('/').pop().split('\\').pop()
        return base.replace(/\.md$/i, '')
      }

      /** 一条命中 → 气泡卡片（聊天卡片与侧栏复用）。 */
      function CitationCard(props) {
        var item = props.item && typeof props.item === 'object' ? props.item : {}
        var t = props.t
        var citekey = String(item.citekey || '').trim()
        var title = String(item.title || '').trim() || citationShortTitle(item.notePath) || t('cite.noPath')
        var page = num(item.page)
        var snippet = String(item.snippet || item.text || '').replace(/\s+/g, ' ')
        var foot = String(item.citation || item.heading || '')
        return h('button', {
          type: 'button',
          className: 'oke-cite-card',
          onClick: typeof props.onClick === 'function' ? props.onClick : undefined,
          'data-selected': props.selected === true ? 'true' : undefined
        },
          h('div', { className: 'oke-cite-head' },
            citekey ? h('span', { className: 'oke-cite-chip' }, citekey) : null,
            h('span', { className: 'oke-cite-title' }, title),
            page > 0 ? h('span', { className: 'oke-cite-page' }, fill(t('cite.page'), { page: page })) : null
          ),
          snippet ? h('div', { className: 'oke-cite-snippet' }, snippet) : null,
          foot ? h('div', { className: 'oke-cite-foot' }, foot) : null
        )
      }

      /**
       * 聊天里的 lit_search 工具视图：读 tool result 的 `meta`（presentationMeta），
       * 折叠头显示检索词/命中数，展开是引用气泡卡片；点卡片打开右侧栏引用详情。
       */
      function LitSearchRow(props) {
        var t = props.t
        var block = props.block && typeof props.block === 'object' ? props.block : {}
        var meta = block.meta && typeof block.meta === 'object' ? block.meta : null
        var hits = meta && Array.isArray(meta.hits) ? meta.hits : []
        var openCitation = typeof props.openCitation === 'function' ? props.openCitation : null
        var disclosure = typeof props.useDisclosure === 'function' ? props.useDisclosure() : null
        var expanded = disclosure === null || disclosure.expanded !== false
        var toggle = disclosure && typeof disclosure.toggle === 'function' ? disclosure.toggle : function () {}
        var searchId = meta ? String(meta.searchId || '') : ''
        var count = meta ? num(meta.count) : hits.length
        var took = meta ? num(meta.took) : 0
        var query = meta ? String(meta.query || '') : ''
        var summary = meta
          ? fill(t('cite.tool.summary'), { query: query || '—', count: fmtNum(count), took: took })
          : t('cite.tool.old')
        var openAll = function (event) {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          if (openCitation && searchId) openCitation(citationAddress(searchId))
        }
        var header = h('div', {
          className: 'oke-cite-tool-head',
          role: 'button',
          tabIndex: 0,
          'aria-expanded': expanded ? 'true' : 'false',
          onClick: toggle,
          onKeyDown: function (event) {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            toggle()
          }
        },
          h('span', { className: 'oke-cite-tool-title' }, '📚 ' + t('cite.tool.title')),
          h('span', { className: 'oke-cite-tool-summary' }, summary),
          searchId && openCitation
            ? h('span', {
              className: 'oke-hint',
              role: 'button',
              tabIndex: 0,
              onClick: openAll,
              onKeyDown: function (event) {
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                openAll(event)
              }
            }, t('cite.tool.openAll'))
            : null
        )
        var body = null
        if (expanded) {
          if (!meta) body = h('div', { className: 'oke-hint' }, t('cite.tool.old'))
          else if (hits.length === 0) body = h('div', { className: 'oke-hint' }, t('cite.tool.empty'))
          else {
            body = h('div', { className: 'oke-cite-tool-body' },
              h('div', { className: 'oke-cite-list' },
                hits.slice(0, 8).map(function (hit, index) {
                  return h(CitationCard, {
                    key: index,
                    item: hit,
                    t: t,
                    onClick: function () {
                      if (openCitation) openCitation(citationAddress(searchId, index))
                    }
                  })
                })
              )
            )
          }
        }
        return h('div', { className: 'oke-cite-tool' }, header, body)
      }

      /** 右侧栏「文献引用」标签：从资源 provider 读回 /cite 结果并渲染。 */
      function CitationTab(props) {
        var info = typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
        var tab = info && info.tab ? info.tab : null
        var address = tab && tab.contentId ? String(tab.contentId) : ''
        var parsed = parseCitationAddress(address)
        // 始终调用 useResource（hooks 顺序固定）；非法地址给一个不会被真正打开的占位地址。
        var lookup = address || CITATION_ADDRESS + 'search/invalid'
        var resource = typeof props.useResource === 'function' ? props.useResource(lookup) : null
        return h(CitationTabBody, { t: props.t, parsed: parsed, resource: resource })
      }

      function CitationTabBody(props) {
        var t = props.t
        var parsed = props.parsed
        var resource = props.resource && typeof props.resource === 'object' ? props.resource : {}
        var value = resource.value && typeof resource.value === 'object' ? resource.value : null
        var failure = resource.failure || null
        var selectedPair = useState(value && typeof value.selectedIndex === 'number' ? value.selectedIndex : null)
        var selected = selectedPair[0]
        var setSelected = selectedPair[1]
        var copiedPair = useState('')
        var copied = copiedPair[0]
        var setCopied = copiedPair[1]
        var copyPath = function (path) {
          var text = String(path || '')
          if (!text || typeof navigator === 'undefined' || !navigator.clipboard) return
          try {
            navigator.clipboard.writeText(text).then(function () { setCopied(text) }, function () { setCopied('') })
          } catch (error) { setCopied('') }
        }
        if (!parsed) return h('div', { className: 'oke-hint' }, t('cite.expired'))
        if (failure) return h('div', { className: 'oke-warn', role: 'status' }, readableError(failure.message || failure))
        if (!value) return h('div', { className: 'oke-hint' }, t('cite.loading'))
        var items = Array.isArray(value.items) ? value.items : []
        if (items.length === 0) return h('div', { className: 'oke-hint' }, t('cite.empty'))
        var active = typeof selected === 'number' && selected >= 0 && selected < items.length ? items[selected] : null
        var head = h('div', { className: 'oke-stack' },
          h('div', { className: 'oke-section-title' },
            h('span', null, t('cite.tab')),
            h('b', null, fill(t('cite.summary'), { query: value.query || '—', count: fmtNum(value.count), took: num(value.took) }))
          ),
          active
            ? h('div', { className: 'oke-cite-tool' },
              h('div', { className: 'oke-cite-meta' },
                h('span', null, t('cite.selected') + '：' + (String(active.citekey || '').trim() || t('cite.rank', { n: num(active.index) + 1 }))),
                active.title ? h('span', null, String(active.title)) : null,
                active.heading ? h('span', null, String(active.heading)) : null
              ),
              h('div', { className: 'oke-cite-quote' }, String(active.text || active.snippet || '')),
              String(active.notePath || '')
                ? h('div', { className: 'oke-stack' },
                  h('div', { className: 'oke-cite-path' }, fill(t('cite.note'), { path: String(active.notePath) })),
                  h(Btn, {
                    label: copied === String(active.notePath) ? t('cite.copied') : t('cite.copyPath'),
                    onClick: function () { copyPath(active.notePath) }
                  })
                )
                : h('div', { className: 'oke-hint' }, t('cite.noPath'))
            )
            : null,
          h('div', { className: 'oke-cite-list' },
            items.map(function (item, index) {
              return h(CitationCard, {
                key: index,
                item: item,
                t: t,
                selected: index === selected,
                onClick: function () {
                  setSelected(index)
                  citationOpenRef.open(null, citationAddress(parsed.searchId, index))
                }
              })
            })
          )
        )
        return h('div', { className: 'oke-stack' }, head)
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
        var tokenMsgPair = useState(null)
        var tokenMessage = tokenMsgPair[0]
        var setTokenMessage = tokenMsgPair[1]
        var testingPair = useState(false)
        var tokenTesting = testingPair[0]
        var setTokenTesting = testingPair[1]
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

        var applySettings = function (settings) {
          if (!settings || typeof settings !== 'object') return
          setSnap(function (prev) {
            return Object.assign({}, prev || {}, { settings: settings })
          })
          setForm(normalizeForm(settings))
          setInitial(normalizeForm(settings))
        }

        var clearToken = function () {
          if (saving) return
          setTokenMessage(null)
          setError(null)
          post('settings', { patch: { mineruApiToken: '' } }).then(function (settings) {
            if (!aliveRef.current) return
            applySettings(settings)
            setTokenMessage(t('mineru.token.clear') + ' · ' + t('settings.saved'))
          }).catch(function (cause) {
            if (!aliveRef.current) return
            setError(t('settings.saveFailed', { msg: readableError(cause) }))
          })
        }

        var testToken = function () {
          if (tokenTesting) return
          setTokenTesting(true)
          setTokenMessage(null)
          setError(null)
          post('act', { action: 'mineruTest' }).then(function (value) {
            if (!aliveRef.current) return
            setTokenTesting(false)
            setTokenMessage(value && value.message ? String(value.message) : t('settings.saved'))
          }).catch(function (cause) {
            if (!aliveRef.current) return
            setTokenTesting(false)
            setError(readableError(cause))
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
            if (field.type === 'password') {
              // 留空 = 不改；只有输入了新 Token 才提交。
              var token = value === undefined || value === null ? '' : String(value).trim()
              if (token) patch[field.key] = token
              return
            }
            var text = value === undefined || value === null ? '' : String(value)
            if (text === String(initial[field.key] === undefined ? '' : initial[field.key])) return
            if (field.type === 'int') {
              var parsed = Number(text)
              var minValue = field.min === 0 ? 0 : 1
              if (!Number.isInteger(parsed) || parsed < minValue) {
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
          } else if (field.type === 'select') {
            var selected = value === undefined || value === null ? '' : String(value)
            control = h('select', {
              id: id,
              className: 'oke-select',
              value: selected,
              onChange: function (event) { setField(key, event.target.value) }
            },
              (field.options || []).map(function (option) {
                return h('option', { key: option, value: option }, t(field.optionGroup + '.' + option))
              })
            )
          } else if (field.type === 'password') {
            var tokenSet = !!(snap && snap.settings && snap.settings.mineruApiTokenSet)
            var expiresAt = snap && snap.settings ? snap.settings.mineruTokenExpiresAt : null
            var expiresEstimated = !!(snap && snap.settings && snap.settings.mineruTokenExpiresEstimated)
            var statusText = (tokenSet ? t('mineru.token.set') : t('mineru.token.unset')) + ' · '
              + fmtTokenExpiry(expiresAt, expiresEstimated, t)
            control = h('div', { className: 'oke-stack' },
              h('input', {
                id: id,
                className: 'oke-input',
                type: 'password',
                value: value === undefined || value === null ? '' : String(value),
                placeholder: t('mineru.token.placeholder'),
                spellCheck: false,
                autoComplete: 'new-password',
                onChange: function (event) { setField(key, event.target.value) }
              }),
              h('div', { className: 'oke-row-inline' },
                h(Btn, {
                  label: tokenTesting ? t('mineru.token.testing') : t('mineru.token.test'),
                  disabled: tokenTesting,
                  onClick: testToken
                }),
                h(Btn, { label: t('mineru.token.clear'), disabled: saving || !tokenSet, onClick: clearToken })
              ),
              h('div', { className: 'oke-hint' }, statusText),
              h('div', { className: 'oke-hint' }, t('mineru.token.testCost')),
              h('div', { className: 'oke-hint' }, t('mineru.token.ttlHint')),
              tokenMessage ? h('div', { className: 'oke-msg', role: 'status' }, tokenMessage) : null
            )
          } else {
            control = h('input', {
              id: id,
              className: 'oke-input',
              type: field.type === 'int' ? 'number' : 'text',
              min: field.type === 'int' ? (field.min === 0 ? 0 : 1) : undefined,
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
          children.push(h(VaultBlock, { key: 'vault', snap: snap, t: t, saving: saving }))
          children.push(h('div', { key: 'groups', className: 'oke-stack' },
            GROUPS.map(function (group) {
              return h('section', { className: 'oke-group', key: group.id },
                h('h4', { className: 'oke-group-title' }, t('group.' + group.id)),
                group.id === 'mineru' ? h('p', { className: 'oke-hint' }, t('mineru.groupHint')) : null,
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
          var value = settings[field.key]
          if (field.type === 'select' && value !== undefined && value !== null && value !== '') {
            value = props.t(field.optionGroup + '.' + String(value))
          }
          return h(InfoRow, {
            key: field.key,
            label: props.t('field.' + field.key),
            value: formatValue(value, props.t)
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

        // 设置页的知识库目录选择器需要 uiWorkspace（可能比本插件晚挂载，所以存 ctx、点击时再查）。
        pluginCtx = ctx
        addCleanup(function () { if (pluginCtx === ctx) pluginCtx = null })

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
            sidebarSvc = sidebar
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

        // 文献引用 UI：聊天卡片（tool.call.toolview）+ 原生右侧栏「文献引用」标签。
        // 这些 service 由 DSH Web 应用提供；缺失时只丢引用 UI，面板/设置页不受影响。
        try {
          ctx.inject(['resources', 'sidebarRight', 'sidebarRightTabs'], function (scope) {
            var resources = serviceOf(scope, 'resources')
            var sidebarRight = serviceOf(scope, 'sidebarRight')
            var sidebarRightTabs = serviceOf(scope, 'sidebarRightTabs')

            if (resources && typeof resources.register === 'function') {
              var offProvider = resources.register({
                protocol: CITATION_PROTOCOL,
                async *open(address, options) {
                  var parsed = parseCitationAddress(address)
                  if (!parsed) throw new Error(t('cite.expired'))
                  var payload = await post('cite', {
                    searchId: parsed.searchId,
                    index: parsed.index === null ? undefined : parsed.index
                  })
                  yield { ok: true, value: payload }
                  var signal = options && options.signal
                  if (signal) {
                    await new Promise(function (resolve) {
                      if (signal.aborted) return resolve()
                      signal.addEventListener('abort', function () { resolve() }, { once: true })
                    })
                  }
                }
              })
              addCleanup(offProvider)
            }

            if (sidebarRightTabs && typeof sidebarRightTabs.register === 'function') {
              var offType = sidebarRightTabs.register({
                id: CITATION_TAB_ID,
                kind: CITATION_PROTOCOL,
                patterns: [CITATION_ADDRESS + '**'],
                priority: 'builtin',
                canOpen: function (address) { return parseCitationAddress(address) !== null },
                title: function () { return t('cite.tab') }
              })
              addCleanup(offType)
            }

            if (sidebarRight && typeof sidebarRight.openResourceIn === 'function') {
              citationOpenRef.open = function (sessionId, address) {
                if (!address) return
                try { sidebarRight.openResourceIn(sessionId, address) } catch (error) { /* 面板可能不可用 */ }
              }
              addCleanup(function () { citationOpenRef.open = function () {} })
            }

            if (ctx.slots && typeof ctx.slots.inject === 'function') {
              try {
                var offPane = ctx.slots.inject('sidebar.right.pane.tab', function () {
                  return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: CITATION_TAB_ID, locale: NS }, CitationTab)
                })
                addCleanup(offPane)
              } catch (error) { /* 该 slot 不可用：只丢侧栏标签体 */ }
            }
          })
        } catch (error) { /* 旧宿主：引用 UI 静默缺席 */ }

        // 聊天引用卡片：lit_search 的结构化 meta → 气泡卡片；点开右侧栏引用详情。
        if (ctx.slots && typeof ctx.slots.inject === 'function' && typeof ctx.slots.register === 'function') {
          try {
            var toolviewOff = ctx.slots.inject('tool.call.toolview', function () {
              return ctx.slots.register({
                name: 'tool.call.toolview',
                key: 'lit_search',
                locale: NS,
                inject: function (sessionId) {
                  return { openCitation: function (address) { citationOpenRef.open(sessionId, address) } }
                }
              }, LitSearchRow)
            })
            addCleanup(toolviewOff)
          } catch (error) { /* 该 slot 不可用：聊天里退回通用工具行 */ }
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
          actionSummaryText: actionSummaryText,
          citationAddress: citationAddress,
          parseCitationAddress: parseCitationAddress,
          citationShortTitle: citationShortTitle
        }
      }
    }
  })
})()
