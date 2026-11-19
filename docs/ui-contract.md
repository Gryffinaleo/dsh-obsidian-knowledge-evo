# 插件界面契约（host 半边 ↔ client 半边）

本文件是 `src/library/ui.ts`（host HTTP 接口）与 `src/client.js`（浏览器界面）之间**唯一**的接口约定。
两边都按此实现，不得单方面改字段名。

## 传输

host 侧注册路由用的是 `connection` 服务（与 dsh-context 同款），**不是** webServer：

```js
ctx.inject(['connection'], c => {
  const connection = c.get('connection')
  if (typeof connection?.fetch?.register !== 'function') return
  c.effect(() => connection.fetch.register({
    path: '/api/obsidian-knowledge-evo/state',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (req) => Response.json({ ok: true, value: snapshot }),
  }), 'obsidian-knowledge-evo: state route')
})
```

- 全部为 `POST`，请求体 JSON，响应 `Response.json(...)`，统一信封：
  - 成功 `{ ok: true, value: <T> }`
  - 失败 `{ ok: false, error: { code, message } }`
- client 侧用**相对路径、无前导斜杠**：`fetch('api/obsidian-knowledge-evo/state', { method:'POST', headers:{'content-type':'application/json'}, body:'{}' })`
- 路由前缀固定 `/api/obsidian-knowledge-evo/`。

## 路由清单

| 路由 | 请求体 | 返回 `value` |
|---|---|---|
| `/api/obsidian-knowledge-evo/state` | `{}` | `Snapshot` |
| `/api/obsidian-knowledge-evo/act` | `{ action: 'sync' \| 'index' \| 'start' \| 'pause' \| 'resume' \| 'stop' \| 'mineruFallback' \| 'mineruTest', useLocalOcr?: boolean }` | `{ message: string }` |
| `/api/obsidian-knowledge-evo/settings` | `{ patch: Record<string, unknown> }` | `Settings` |
| `/api/obsidian-knowledge-evo/vault-check` | `{ path?: string }`（省略 = 检测当前生效库） | `VaultReport`（只读检测，不落盘） |
| `/api/obsidian-knowledge-evo/vault-set` | `{ path: string }` | `{ saved: boolean, restartRequired: boolean, report: VaultReport, vaultPath: string, source?: string }` |
| `/api/obsidian-knowledge-evo/cite` | `{ searchId: string, index?: number }` | `CitePayload`（按 `lit_search` 的 searchId 回查命中；过期返回 `error.code = 'expired'`） |
| `/api/obsidian-knowledge-evo/models` | `{}` | `{ vision: string[]; embedding: string[] }` |

`act` 的语义：
- `sync`：跑一次增量镜像同步（同 `/obsidian sync`），立即返回"已开始"或"当前有任务在跑"，**不阻塞请求**。
- `index`：跑一次增量建库（含补 OCR 与补充材料），同样立即返回。进度 `state` 为 `stopped` 时，同一个 `index` 动作就是"继续建索引"。
- `pause` / `resume`：**只作用于自动同步**——暂停时 watcher 不再触发同步；恢复时若 `state.interrupted.action === 'index'` 会自动续跑被打断的建索引。正在跑的 OCR/向量化**不会**被暂停中断。
- `stop`：停止当前正在跑的任务。宿主写 `<libraryDir>/stop.flag`，python 逐页/逐批检查后停在边界；已完成的页缓存保留。没有任务在跑时返回"当前没有任务在跑"。
- `mineruFallback`：回答 MinerU 额度/Token 确认气泡。`useLocalOcr: true` = 本次任务临时改用本地 Ollama 并继续；`false` = 停止任务并暂停自动同步。没有待确认决策时返回 bad-request。
- `mineruTest`：测试 MinerU Token（提交官方 1 页演示 PDF，消耗 1 页额度），返回 `{ message, ok }`。

## Snapshot

```jsonc
{
  "at": "2026-11-05T03:00:00.000Z",   // ISO 字符串
  "vault": "E:\\Obsidian-Database",
  "zotero": "E:\\Zotero-Database\\Papers",
  "baseDir": "E:\\Obsidian-Database\\04Embedded-vector",
  "state": {                           // 来自 .dsh/runtime/library/library-state.json
    "paused": false,                   // 自动同步是否暂停（不影响正在跑的任务）
    "pausedAt": null,
    "pendingEvents": 0,
    "lastEventAt": "2026-11-05T02:11:00.000Z",
    "lastSyncAt": "2026-11-05T02:10:00.000Z",
    "interrupted": null                // 被 stop 打断的任务 { action, at, docId }；续跑完成后清空
  },
  "busy": "index" | "sync" | null,      // 进程内任务槽：建索引 / 同步镜像 / 空闲
  "queue": {                            // 队列口径：回答"全库多少篇、还剩多少要做"
    "totalDocs": 371,                   // controller.indexDocs() 能看到的文献数（镜像优先，兜底 storage）
    "indexedDocs": 366,                 // docs.jsonl 里有指纹的条目
    "notIndexedDocs": 5,                // totalDocs - indexedDocs
    "pendingOcrDocs": 9,                // needsOcr > 0 的文献数
    "pendingOcrPages": 3335,
    "remainingDocs": 14,                // notIndexedDocs + pendingOcrDocs（两者互斥）
    "mirrorDocs": 0,                    // state.docs 里已有笔记的条目数
    "mirrorMissing": 371,               // totalDocs - mirrorDocs
    "etaHours": 55.6                    // 与 ocr.etaHours 同口径
  },
  "progress": {                          // 当前/上次运行进度；没有 progress.json 时为 null
    "state": "running",                  // running | waiting-user（等 MinerU 确认）| stopped（可续跑）| paused | stale | idle
    "action": "index",
    "docId": "KCFYG7KU",                 // 当前 Zotero 主附件 key（docId 与 docs.jsonl 同口径）
    "title": "无线电电子学计量",
    "docIndex": 2,                       // 本轮扫描位置（含会被跳过的文献）
    "docTotal": 371,
    "queueIndex": 2,                     // 待办队列位置（跳过的不占号）
    "queueTotal": 9,
    "phase": "mineru:wait",              // start|fingerprint|extract*|chunk|embed|supplement|mineru:plan|mineru:upload|mineru:wait|mineru:collect|mineru:merge|mineru:decision|skip|done|stopped|error
    "pages": { "done": 55, "total": 972, "ocrDone": 40, "ocrTotal": 966 },
    "chunks": { "done": 320, "total": 1355 },
    "lastPage": { "no": 55, "ocr": true, "cached": false, "seconds": 36.2 },
    "lastOcrSeconds": 36.2,             // 最近一次真实 OCR 的页耗时（文本页为 0，不覆盖它）
    "startedAt": "2026-11-05T04:40:00.000Z",
    "updatedAt": "2026-11-05T04:40:11.000Z",
    "message": "完成：处理 1 篇，失败 0 篇"
  },
  "mineru": {                            // MinerU 后端/Token/今日额度（Token 明文永不出现在这里）
    "provider": "mineru",               // auto 解析后的实际后端：mineru | ollama
    "enabled": true,
    "tokenSet": true,
    "tokenFingerprint": "ab12cd34ef56",  // sha1 前 12 位，仅用于排错
    "tokenExpiresAt": "2026-12-01T00:00:00.000Z", // 可解析 JWT exp 时给出，否则 null
    "day": "2026-11-07",
    "pagesToday": 120,
    "filesToday": 3,
    "dailyPageLimit": 2000,
    "remainingPages": 1880,
    "exhausted": false,
    "resetAt": "2026-11-08T00:00:00.000Z",
    "waiting": false,                   // 是否有待确认的额度/Token 决策
    "lastError": ""
  },
  "prompt": {                            // 非空时面板弹确认气泡（持久化在 library-state.pendingDecision）
    "kind": "quota",                    // quota | token
    "message": "MinerU 今日额度不足：本篇需要 120 页，今日剩余 40 页……是否改用本地 Ollama 继续？",
    "docId": "KCFYG7KU",
    "title": "无线电电子学计量",
    "pagesNeeded": 120,
    "pagesRemaining": 40,
    "dailyLimit": 2000,
    "day": "2026-11-07",
    "rawCode": "-60018",
    "at": "2026-11-07T06:00:00.000Z"
  } | null,
  "index": {                           // 当前活动索引（无索引时各字段为 0 / null）
    "name": "bge-m3-latest-1024",
    "count": 36239,                    // 向量块数
    "docs": 366,                       // 有指纹的文献数
    "pages": 14999,
    "mb": 142,
    "dim": 1024,
    "model": "bge-m3:latest",
    "updatedAt": "2026-11-05T01:54:00.000Z"
  },
  "ocr": {
    "pendingPages": 5089,             // docs.jsonl 里 needsOcr 之和（OCR 完成的页不再计入）
    "donePages": 54,                  // ocr-cache 下真正拿到文本的页数（空文件不算）
    "pendingDocs": 31,                // needsOcr > 0 的文献数
    "failedPages": 0,                 // 上一轮 OCR 失败、下一轮会重试的页数
    "givenUpPages": 0,                // 连续 3 次失败后放弃的页数
    "secPerPage": 36.2,               // 实测速率；趋势样本不足时回退到最近一页耗时
    "etaHours": 51.1,                 // pendingPages * secPerPage / 3600
    "running": true                   // 任务槽占着 index，或 progress 在 2 分钟内更新过
  },
  "trend": [                          // 时间正序，最多 180 个采样点
    { "t": 1762300000000, "docs": 366, "chunks": 36239, "ocrPages": 32, "pendingPages": 5143 }
  ],
  "settings": { /* 见下 */ },
  "models": { "vision": ["deepseek-ocr:latest"], "embedding": ["bge-m3:latest"] }
}
```

趋势数据由 host 采样写入 `.dsh/runtime/library/metrics.jsonl`（每行一个 JSON，追加），
采样节流：距上次采样 ≥ 60 秒才写；保留最近 2000 行（超出时重写文件）。每次 `state` 调用都触发一次采样判断。

## 进度与日志

- 运行进度写在 `.dsh/runtime/library/progress.json`（原子写、节流 1 秒）；`Snapshot.progress` 直接读它。
- 逐页日志写在 `.dsh/runtime/library/logs/ocr-YYYY-MM-DD.log`，格式
  `[HH:MM:SS] <docId> <标题> (i/N) 第 p/P 页 OCR 36.2s · 本篇 OCR 40/966`；
  插件与 `scripts/build-index.mjs` 都写这一份。
- 建索引有跨进程锁 `.dsh/runtime/library/index.lock`（pid/host/startedAt）：插件面板与命令行
  只有一个能跑，另一个会得到"已有任务在跑（pid …）"。pid 已退出或锁龄超过 6 小时视为过期。
- 「停止当前任务」写 `.dsh/runtime/library/stop.flag`；`doc_extract.py` 每页之间、`embed.py`
  每批之间检查，停下后已完成页缓存保留，下次运行命中缓存续跑。任务结束时会删除该标记。
- 镜像笔记里有两类受管区块，块外内容永不被改写：
  `<!-- ls:begin -->…<!-- ls:end -->`（元数据/摘要/图片/补充材料，同步重写）与
  `<!-- ls:status:begin -->…<!-- ls:status:end -->`（索引状态，同步与建索引各自更新）。
- 补充材料（txt/md/csv/html/docx/pptx/xlsx）单独入库，docId 形如 `<主附件key>-sNN`，
  记录带 `parentDocId`；检索引文仍指向父笔记并标注「补充材料 NN」。

## Settings

```jsonc
{
  "zoteroDataDir": "E:\\Zotero-Database\\Papers",
  "vaultPath": "E:\\Obsidian-Database",
  "ocrModel": "deepseek-ocr:latest",
  "embedModel": "bge-m3:latest",
  "ollamaBaseUrl": "http://127.0.0.1:11434",
  "pythonExe": "D:\\miniconda3\\envs\\agent-env\\python.exe",
  "layoutModelPath": "",
  "ocrDpi": 150,
  "ocrEnabled": true,
  "ocrTimeoutMs": 600000,
  "ocrStallTimeoutMs": 300000,
  "figurePageFallback": false,           // 默认关；开=无内嵌图的页也渲染整页 PNG（很慢）
  "figureCaptions": false,               // 默认关；开=pymupdf.layout 识别图注（约 2-3 秒/页）
  "chunkChars": 900,
  "embedBatch": 8,
  "debounceMs": 5000,
  "autoSyncOnStart": true,
  "ocrProvider": "auto",                 // auto | ollama | mineru
  "mineruBaseUrl": "https://mineru.net",
  "mineruModel": "vlm",                  // vlm | pipeline
  "mineruLanguage": "ch",
  "mineruScope": "ocr-pages",            // ocr-pages | whole-document
  "mineruMaxPagesPerRequest": 200,       // 1..600，超过自动拆段
  "mineruDailyPageLimit": 2000,
  "mineruPollIntervalMs": 3000,
  "mineruRequestTimeoutMs": 600000,
  "mineruDecisionTimeoutMs": 600000,     // 0 = 永久等待；超时按"否"
  "mineruApiTokenSet": true,             // 只读：Token 是否已配置
  "mineruTokenSetAt": "2026-11-07T08:46:00.000Z", // 只读：服务端保存 Token 的时间
  "mineruTokenExpiresAt": null,          // 只读：JWT exp 或保存时间 + 90 天估算
  "mineruTokenExpiresEstimated": false,  // 只读：true = 按 90 天有效期估算
  "mineruTokenFingerprint": "ab12cd34ef56",
  "vaultPathSource": "settings-ui",       // 只读：config | settings-ui | detected | env | none
  "syncBib": true,                        // 同步时导出 03Reference/library.bib（BibTeX）
  "bib": {                                // 只读：最近一次 BibTeX 导出摘要（没跑过为 null）
    "ok": true,
    "path": "03Reference/library.bib",
    "entries": 417,
    "refs": 417,
    "updatedAt": "2026-11-19T13:30:00.000Z",
    "missingCites": 0,
    "skipped": "unchanged"                // unchanged | dry-run | stopped | unsupported | error | io（可选）
  }
}
```

`vaultPath` 决定插件把镜像/索引/运行期状态放在哪个 Obsidian 库，解析优先级见下；它总是按绝对路径使用，
与会话当前工作目录无关（所以在任何工作区里都能调用同一个库）。设置页通过 `vault-check` / `vault-set` 修改：
检测报告里 `level: 'error'` 的项会阻止保存；保存写进**当前生效库**的 `settings-ui.json` 的 `vaultPath`，
插件重新加载（或重启 DSH）后生效。

`mineruApiToken` **不在此回显**：保存时通过 `settings.patch.mineruApiToken` 传新 Token（非空覆盖），
传空串表示清除；视图只返回 `mineruApiTokenSet / mineruTokenSetAt / mineruTokenExpiresAt / mineruTokenExpiresEstimated / mineruTokenFingerprint`。
`mineruTokenSetAt` 由服务端在保存 Token 时写入，客户端传了也会被丢弃。
Token 也可以放在环境变量 `MINERU_API_TOKEN`。日志、快照、错误消息都不包含 Token 明文。

`ocrTimeoutMs` 是**单页** OCR 超时（0 = 单页不设限）；`ocrStallTimeoutMs` 是停滞看门狗：
python 子进程这么久没有任何输出就杀掉本次运行、继续下一篇。

`settings` 路由保存到 `.dsh/runtime/library/settings-ui.json`（只存被改过的键）。
`resolveLibrarySettings` 的优先级：`platformConfig` 里显式给的值 > `settings-ui.json` > `DSH_KNOWLEDGE_VAULT` 等环境变量 > 自动发现 > 默认值。
保存后 `settings.ui` 里的值立即生效（controller 每次用到时重读，不需要重启）。

## VaultReport（知识库完整性检测）

```jsonc
{
  "path": "E:\\Obsidian-Database",       // 规范化后的绝对路径
  "ok": true,                            // = 没有任何 level:'error' 的检查项
  "summary": { "ok": 12, "warn": 1, "error": 0 },
  "checks": [
    { "id": "path",     "level": "ok",   "label": "目录存在",       "detail": "E:\\Obsidian-Database" },
    { "id": "obsidian", "level": "ok",   "label": "Obsidian 库标志", "detail": ".obsidian/ 存在（app.json）" },
    { "id": "skeleton", "level": "warn", "label": "目录骨架",       "detail": "缺少 03Reference（首次使用可忽略）" },
    { "id": "index",    "level": "error","label": "向量索引",       "detail": "vectors.f32 大小与 count × dim 不一致（可能写入未完成）" }
  ],
  "stats": { "literatureNotes": 412, "knowledgeNotes": 3, "projectNotes": 8, "bibEntries": 400, "runtimeState": true, "indexedDocs": 417 },
  "index": { "name": "bge-m3-latest-1024", "model": "bge-m3:latest", "dim": 1024, "count": 42000, "bytes": 172032000, "hasChunks": true, "indexes": 1 }
}
```

检查项 id：`path`、`exists`、`obsidian`、`skeleton`、`literature`、`bib`、`runtime`、`state`、`index`、`writable`、`disk`、`zotero`。
`error` 阻断保存；`warn` 允许保存但界面展示提醒。相对路径可检测，但会多一条「建议改绝对路径」的 warn
（相对路径在不同工作区会解析到不同目录）。

## 文献引用契约（聊天卡片 + 右侧栏）

**工具输出**：`lit_search` 注册时声明 `output = { schema, render, presentationMeta }`。
模型看到的是 `render` 出的文本（与 2.2 版逐字一致）；宿主把 `presentationMeta(args, value)` 记进 tool result 的 `meta`：

```jsonc
{
  "searchId": "1a2b3c4d",           // 本次检索 id（host 内存 LRU 20 条）
  "query": "海杂波建模",
  "took": 1.2,
  "count": 59498,
  "hits": [
    { "rank": 1, "docId": "ABCD1234", "notePath": "02Literature/808/Clutter/马 - 2022 - 海杂波.md",
      "page": 82, "heading": "第三章 海浪谱", "title": "…", "citekey": "ma2022",
      "citation": "[[02Literature/…]] · p.82 · [@ma2022]", "snippet": "≤240 字摘录" }
  ]
}
```

**client 侧注册**：
- `ctx.slots.register({ name: 'tool.call.toolview', key: 'lit_search' }, LitSearchRow)`：读 `block.meta` 渲染引用气泡卡片；点卡片/头部走 `sidebarRight.openResourceIn(sessionId, address)`。
- `ctx.inject(['resources','sidebarRight','sidebarRightTabs'], …)` 可选集成：
  - `ctx.resources.register({ protocol: 'obsidian-citation', async *open(address, { signal }) { yield { ok: true, value }; … } })`，`open` 里 POST `cite` 取数据；
  - `ctx.sidebarRightTabs.register({ id: 'obsidian-knowledge-evo:citation', kind: 'obsidian-citation', patterns: ['dsh-resource://obsidian-citation/**'], priority: 'builtin', canOpen, title })`；
  - `ctx.slots.register({ name: 'sidebar.right.pane.tab', key: 'obsidian-knowledge-evo:citation' }, CitationTab)`。

**地址**：`dsh-resource://obsidian-citation/search/<searchId>`（列表）或 `.../search/<searchId>/<index>`（单条选中）。
searchId 只活在 host 进程内存里，DSH 重启后 `cite` 返回 `expired`，标签体显示「重新检索」提示。
服务缺失/旧宿主时以上注册整体跳过，面板与设置页不受影响。

**`CitePayload`**（`/cite` 返回的 `value`）：

```jsonc
{
  "searchId": "1a2b3c4d", "query": "海杂波建模", "took": 1.2, "count": 59498,
  "at": "2026-11-19T13:40:00.000Z",
  "items": [
    { "index": 0, "rank": 1, "docId": "ABCD1234", "notePath": "02Literature/…/马 - 2022 - 海杂波.md",
      "page": 82, "heading": "第三章 海浪谱", "title": "…", "citekey": "ma2022",
      "citation": "[[02Literature/…]] · p.82 · [@ma2022]",
      "snippet": "≤400 字摘录", "text": "≤800 字正文" }
  ],
  "selectedIndex": 0              // 请求带 index 时回传，否则 null
}
```

## client 侧要求

- 模块壳：`window.__ModuleLoader__.load({ id: 'dsh-obsidian-knowledge-evo', factory(require) { … return { inject, apply } } })`。
- `inject: ['slots', 'locale']`，其余服务用 `ctx.inject(['betterSidebar'], …)` 之类的可选注入，缺了不能崩。
- 文案：`ctx.locale.register('obsidian-knowledge-evo', { zh, en })`，组件通过注册项的 `locale:` 拿 `props.t`。
- 样式：**不许** require `@deepseek-ai/dsh-client-ui-primitives`；自写控件；颜色只用 `var(--dsw-alias-*)` 主题 token；
  样式用 `ctx.effect(() => styles.insert(css))` 或 `<style>` 元素注入，类名统一前缀 `oke-`。
- 侧边栏面板：`ctx.betterSidebar.registerTab({ id: 'obsidian-knowledge-evo:library', title, description, order, component })`，
  `component(props)` 收到 `{ ctx, scope, tab, visible }`；`visible === false` 时停止轮询。
- 参数页：`ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({ name:'plugins.bundle.config', key:'dsh-obsidian-knowledge-evo', locale:'obsidian-knowledge-evo' }, SettingsPage))`。
- 轮询：面板可见时每 3 秒 `POST state`；参数页只在挂载时取一次 `state` + `models`，保存后重新取。
- `Snapshot.prompt` 非空时，面板必须渲染不可关闭的确认气泡，并尝试 `betterSidebar.openTab({ type: TAB_ID })`
  把本页切到前台；两个按钮分别 POST `mineruFallback` 的 `useLocalOcr: true/false`。
- 任何请求失败都要在界面显示一行可读错误，不许静默。
