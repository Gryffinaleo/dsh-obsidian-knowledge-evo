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
| `/api/obsidian-knowledge-evo/act` | `{ action: 'sync' \| 'index' \| 'pause' \| 'resume' }` | `{ message: string }` |
| `/api/obsidian-knowledge-evo/settings` | `{ patch: Record<string, unknown> }` | `Settings` |
| `/api/obsidian-knowledge-evo/models` | `{}` | `{ vision: string[]; embedding: string[] }` |

`act` 的语义：
- `sync`：跑一次增量镜像同步（同 `/lit sync`），立即返回"已开始"或"当前有任务在跑"，**不阻塞请求**。
- `index`：跑一次增量建库（含补 OCR），同样立即返回。
- `pause` / `resume`：暂停/恢复由 Zotero 变更触发的自动更新（同 `/lit pause`、`/lit resume`）。

## Snapshot

```jsonc
{
  "at": "2026-11-05T03:00:00.000Z",   // ISO 字符串
  "vault": "E:\\Obsidian-Database",
  "zotero": "E:\\Zotero-Database\\Papers",
  "baseDir": "E:\\Obsidian-Database\\04Embedded-vector",
  "state": {                           // 来自 .dsh/runtime/library/library-state.json
    "paused": false,
    "pausedAt": null,
    "pendingEvents": 0,
    "lastEventAt": "2026-11-05T02:11:00.000Z",
    "lastSyncAt": "2026-11-05T02:10:00.000Z"
  },
  "busy": "index" | "sync" | null,      // 进程内任务槽：建索引 / 同步镜像 / 空闲
  "progress": {                          // 当前/上次运行进度；没有 progress.json 时为 null
    "state": "running",                  // running | stale（写着 running 但 2 分钟没更新）| idle
    "action": "index",
    "docId": "KCFYG7KU",                 // 当前 Zotero 附件 key
    "title": "无线电电子学计量",
    "docIndex": 2,                       // 本次队列里的第几篇
    "docTotal": 32,
    "phase": "extract:page",             // start|fingerprint|extract|extract:doc|extract:page|extract:reuse|chunk|embed|skip|done|error
    "pages": { "done": 55, "total": 972, "ocrDone": 40, "ocrTotal": 966 },
    "chunks": { "done": 320, "total": 1355 },
    "lastPage": { "no": 55, "ocr": true, "cached": false, "seconds": 36.2 },
    "lastOcrSeconds": 36.2,             // 最近一次真实 OCR 的页耗时（文本页为 0，不覆盖它）
    "startedAt": "2026-11-05T04:40:00.000Z",
    "updatedAt": "2026-11-05T04:40:11.000Z",
    "message": "完成：处理 1 篇，失败 0 篇"
  },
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
  "chunkChars": 900,
  "embedBatch": 8,
  "debounceMs": 5000,
  "autoSyncOnStart": true
}
```

`ocrTimeoutMs` 是**单页** OCR 超时（0 = 单页不设限）；`ocrStallTimeoutMs` 是停滞看门狗：
python 子进程这么久没有任何输出就杀掉本次运行、继续下一篇。

`settings` 路由保存到 `.dsh/runtime/library/settings-ui.json`（只存被改过的键）。
`resolveLibrarySettings` 的优先级：`platformConfig` 里显式给的值 > `settings-ui.json` > `DSH_KNOWLEDGE_VAULT` 等环境变量 > 自动发现 > 默认值。
保存后 `settings.ui` 里的值立即生效（controller 每次用到时重读，不需要重启）。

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
- 任何请求失败都要在界面显示一行可读错误，不许静默。
