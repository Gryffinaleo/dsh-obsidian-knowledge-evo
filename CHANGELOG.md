# CHANGELOG

## 2.0.1 — OCR 队列停摆与进度可见性（2026-11-05）

### 修复：OCR 进度停在 54 页
- **提取器版本化**：`py/doc_extract.py` 增加 `EXTRACTOR_VERSION=2` 并写进 `pages/<docId>.meta.json`；宿主只复用版本一致的缓存。此前 11:06 写下的旧 meta 把已完成 OCR 的 `2YCBVG2H`（54 页）永远记成 `needsOcr=54`，每轮都重跑 + 整篇重嵌，后面的 31 篇（含 966 页扫描书）永远轮不到。
- **`needsOcr` 以本次提取为准**：OCR 跑过的页不再计入待办；失败页计入并在下一轮重试。
- **空缓存不再算完成**：读取 <10 字符的页缓存视为未命中并重 OCR；OCR 失败不再写空 `.md`，改写 `*.fail.json` 记录尝试次数，连续 3 次失败才放弃。
- **失败不废整篇**：部分页失败时 `doc_extract.py` 返回 `ok:true` + `ocrFailed`/`failedPages`，分块与嵌入照常进行。
- **不白嵌**：`py/embed.py` 的 `--replace-doc` 先比对新旧分块，完全一致就跳过整篇重嵌。
- **队列按待补页数升序**：小文献先完成，面板能看到完成数增长。
- **修好自动索引**：`runSync` 内部续跑 `runIndex` 不再被自己的 `busy='sync'` 挡掉（此前事件驱动链永远走不到建索引）。
- **跨进程锁** `.dsh/runtime/library/index.lock`：插件与 `scripts/build-index.mjs` 不会同时 OCR。
- **停滞看门狗**：python 子进程 5 分钟无输出即杀；`ocrTimeoutMs` 改为**单页**超时（默认 10 分钟）。

### 新增：当前扫到哪一篇
- python 通过 stderr 输出 `@@LIT_PROGRESS@@` 结构化进度（先预扫统计本篇需 OCR 页数）。
- 控制器写 `progress.json`（原子、节流 1 秒）与逐页日志 `logs/ocr-YYYY-MM-DD.log`。
- `Snapshot` 新增 `progress`（docId / 标题 / 第几篇 / 页码 / 本篇 OCR 进度 / 最近一页耗时）；面板新增「当前文献」小节。
- `lit_status` 增加"当前：…"一行；`/lit` 输出与面板共用同一套 OCR 计数口径。
- 进程被杀后进度会标成 `stale`，面板显示"上次停在…"，而不是假装还在跑。

### 测试
- 新增 `tests/library-progress.test.mjs`：进度写入/日志/进度行解析/提取器版本/排序/任务槽/锁/OCR 统计。
- 扩展 `tests/library-ui.test.mjs`：`Snapshot.progress`、`stale` 判定、速率回退、空缓存排除。

## 2.0.0 — 双子系统（2026-11-04）

### govern（由 1.0.0 迁入）
- 目录常量迁移到四区结构：`00Projects`（项目，只读）、`01Knowledge`（知识页）、`02Literature`（文献镜像，只读证据）、`03Reference`（`.bib`，只读）。
- 证据来源白名单扩展：知识页可引用 `00Projects/` 与 `02Literature/`；写入目标仍然只有 `01Knowledge/`。
- 健康检查的链接解析、来源上下文与失效来源判定同步识别 `02Literature/`。
- 构建管线支持 `src/` 子目录，`dist/` 镜像同构。

### library（新增）
- 命名规则：主 PDF 依据 **Attanger 重命名后的文件名**（`{firstCreator} - {year} - {title}`）判定，主笔记名取其去扩展名的文件名。
- 补充材料：其余 PDF 的解析结果与其余文本类文件的副本，统一以 `Supplementary - NN - 作者 - 年份 - 标题` 落在 `02Literature/Supplementary/`，`NN` 条目内从 01 递增。
- 视频类（mp4/avi/mkv/mov/webm/flv/wmv…）一律跳过。
- 图片落 `figures/<笔记名>/p<页3位>-fig<序2位>.png`，不使用 `_assets` 一类下划线辅助目录；笔记内用库内绝对 wikilink 引用。
- 取图实现见 `py/figures.py`：数字页提取原生嵌入图（含精确版面框与像素），扫描页退化为整页图 + 原页回链；图注取自版面 `caption` 块，一对一配对，不编造。

### 图片能力（实测）
- 数字页：`get_image_info` + `extract_image` 取原生像素与精确版面框，图注取自版面 caption 块并一对一配对。
- 扫描页：改用 **DocLayout-YOLO**（`doclayout_yolo` + torch CPU，权重 40.7 MB）在整页栅格上检测 `figure`/`table`/`isolate_formula` 并裁剪，实测 0.85–2.3 s/页、figure 置信度 0.96。
- `pymupdf.layout` 仅用于数字页的文字块/图注排序：对纯图像页它返回 0 块，不能切图。
- 本地视觉模型不返回 bounding box（deepseek-ocr 在 grounding 提示下 0 个 `<|det|>`），故图注在扫描页留空，等 OCR 文本合并后再配对，不编造。
- 整页栅格仅在检测不到区域时兜底，并附原页回链。
- 不含任何云端解析依赖（MinerU 已从本机移除）。

### 索引与检索（新增）
- 取证 `py/doc_extract.py`：文本层优先，低于阈值页走本地 Ollama 视觉模型；OCR 按 `(PDF sha1, 页号, 模型, 提示词, DPI)` 页级缓存，可续跑、换模型不丢旧结果；即使 `--no-ocr` 也记录 `needsOcr` 页数，便于事后只补缺文本的文献。
- 分块 `py/chunk.py`：页内分块不跨页；删页眉页脚、拼回断行、识别章节标题并把标题作为独立元数据（嵌入时前置），不重复计入正文。
- 嵌入 `py/embed.py`：批量调 `/api/embed`，L2 归一化写 `vectors.f32`；按分块 id 原地覆盖、`--replace-doc` 清扫旧行，中断可续跑。
- 检索 `py/search.py`：余弦 + 字面命中加成，输出 `[[笔记]] · p.N · [@citekey]` 引文行；`docs.jsonl` 缺 citekey 时自动退化。
- 无界面重建 `scripts/build-index.mjs`：只走文件系统发现 `storage/<附件键>/`，不读 `zotero.sqlite`。

### 事件驱动同步（新增）
- `src/library/watch.ts`：监听 Zotero 数据目录（`zotero.sqlite`/`-wal`/`-shm` 与 `storage/`），5 s 防抖；**不设任何周期定时器**，插件加载后只补跑一次（可配置关闭）。
- `src/library/state.ts`：暂停/恢复状态与条目镜像清单，原子写，损坏或版本不符时退回默认状态。
- `src/library/sync.ts`：主笔记只改写 `<!-- ls:begin -->` … `<!-- ls:end -->` 受管区块，区块外内容不动；改名走原位 rename，删除进 `.trash/`。
- `src/library/controller.ts`：`lit_search`/`lit_index`/`lit_sync`/`lit_pause`/`lit_resume`/`lit_models`/`lit_doctor`/`lit_status` 工具与 `/lit` 命令，同一时刻只允许一个任务。
- 配置卡（`Config`）：`ocrModel`、`embedModel`、`ollamaBaseUrl`、`pythonExe`、`layoutModelPath`、`zoteroDataDir`、`vaultPath`、`ocrDpi`、`ocrEnabled`、`chunkChars`、`embedBatch`、`debounceMs`、`autoSyncOnStart`。不 import schemastery：本插件以本地目录链接方式安装，第三方依赖会按真实路径解析而失败，故按 Standard Schema 手写描述符。
- 文献镜像读取元数据依赖 dsh-zotero 的 **library 组件**（`ctx.zoteroLibrary`），作为可选依赖处理：组件未启用时索引与检索照常工作，只有 `lit_sync` 报出需要启用。

### 修订（同日）
- **仓库搬迁**：源码移到 `<vault>/.dsh/plugins/dsh-obsidian-knowledge-evo`，安装为本地目录 bundle。
- **skill 目录改名适配**：`pathsFor().SKILL`、`isKnowledgeWorkspace`、`check.mjs`、测试 fixture 全部改为 `.dsh/skills/dsh-obsidian-knowledge-evo`；`check.mjs` 会校验已安装 SKILL 的版本号与 `package.json` 一致。
- **加载失败不再静默**：原来 `apply()` 在"知识库不是已注册工作区"时直接 return，表现为插件行在、工具与配置卡都不在。现在拆成两段装配——文献子系统（索引/检索/镜像）不依赖工作区，先装好；知识进化治理才需要 `workspace.attachSession`，缺工作区时自动补注册一次，失败只警告并说明怎么手动加。
- **`vaultPath` 配置项生效**：`discoverVault` 优先级改为 配置 > `DSH_KNOWLEDGE_VAULT` > 已注册工作区扫描，不再只能靠环境变量兜底。
- **配置卡可投影**：`Config` 的 `toJSON()` 改为输出标准 JSON Schema（`type` + `properties`）。此前返回内部描述符（`dict`/`inner`），Host 无法投影，插件行配置状态显示 `unsupported`，界面上等于没有配置卡。
- **插件显示元数据**：新增 `locale/zh.json`、`locale/en.json`（`meta.title`/`meta.description`）与 `icon.svg`，`package.json` 补 `exports`/`files`/`license`。
- **README 重写**：按"一句话定位 + 特性要点 + 安装 + 用法 + 配置 + 边界"的紧凑结构替换原 299 行长文。

## 1.0.0 — 首个公开版本（2026-10-08）

- 监听项目日志，使用模型提取长期知识候选，并根据语义判断新建、补充、重写或不处理。
- 对拟写入知识执行独立校验：逐条检查原始证据、来源链接、语义关系与整页一致性；未通过时停止自动写入。
- 日志删减后重新核对已有知识；唯一来源被清空或删除时，经稳定宽限期后将失据知识可恢复归档。
- 提供人工治理入口，记录待处理事项、决定、变更历史和中断恢复状态。
- 支持处理队列、文件事件防抖、来源指纹去重、退避重试、项目查漏和只读健康检查。
- 提供完整 Vault 的安装说明、插件源码与构建产物、治理规则和自动化测试。
