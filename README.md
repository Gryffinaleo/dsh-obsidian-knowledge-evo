# dsh-obsidian-knowledge-evo 2.0.0

DeepSeek Harness Desktop 插件，一个包两个子系统：

| 子系统 | 职责 |
|---|---|
| `govern` | 项目日志 → 知识页的进化治理（冲突、回滚、健康检查），由 1.0.0 迁入 |
| `library` | Zotero → 库的文献镜像：命名、补充材料、PDF 解析、取图、向量检索 |

## 库结构（四区，仅用普通目录名）

```
00Projects/…                            项目材料（插件只读）
01Knowledge/<集合>/<作者> - <年> - <标题>.md     书籍主笔记
01Knowledge/figures/<笔记名>/p012-fig01.png    书籍插图
02Literature/<集合>/<作者> - <年> - <标题>.md    论文主笔记
02Literature/figures/<笔记名>/…                 论文插图
02Literature/Supplementary/Supplementary - 01 - <作者> - <年> - <标题>.md   其余 PDF 解析结果
02Literature/Supplementary/Supplementary - 02 - <作者> - <年> - <标题>.xlsx 其余文本类文件（只复制）
03Reference/library.bib                 Better BibTeX 自动导出（只读）
04Embedded-vector/<模型>-<维度>/         向量索引（metajson/chunks.jsonl/vectors.npy/notes.json）
.dsh/                                   草稿、缓存、日志、状态（Obsidian 不显示）
```

不使用 `_assets`、`_parsed`、`_drafts` 一类下划线辅助目录：草稿留在 `.dsh/runtime/library/drafts/`，图片统一进 `figures/`。

## 同步触发与暂停

- **事件驱动，不设定时器**：监听 Zotero 数据目录的 `zotero.sqlite-wal` / `zotero.sqlite` / `storage/` 文件事件（防抖 5 s），事件到达才跑一次增量同步；数据本身仍只经 `ctx.zotero` 读取，绝不解析 SQLite 文件。
- 插件加载后做**一次**启动补跑（不是周期任务），之后只在事件或手动 `lit_sync` 时工作。
- `lit_pause` / `lit_resume`（UI 与工具各一份）可随时暂停/恢复；暂停期间只累计待处理事件计数，恢复时一次性排空；状态持久化在 `state.json`，重启后保持。

## 模型选择

| 配置项 | 默认 | 说明 |
|---|---|---|
| `ocrModel` | `deepseek-ocr:latest` | 视觉模型，逐页 OCR 与公式 LaTeX；候选项来自 Ollama `/api/tags` 中 `capabilities` 含 `vision` 的模型 |
| `embedModel` | `bge-m3:latest` | 嵌入模型；候选项为 `capabilities` 含 `embedding` 的模型，维度从网关返回自动识别 |
| `layoutModelPath` | `~/.cache/doclayout/doclayout_yolo_docstructbench_imgsz1024.pt` | DocLayout-YOLO 权重，可换成其他 YOLO 版面模型 |
| `ollamaBaseUrl` | `http://127.0.0.1:11434` | 允许指向别的 Ollama 实例 |
| `pythonExe` | 探测到的解释器 | 需要 pymupdf / pymupdf-layout / doclayout_yolo |

更换 `embedModel` 或切块版本 → 自动落到新的 `04Embedded-vector/<模型>-<维度>/` 目录（旧索引保留，可回退）；更换 `ocrModel` → 页级缓存键含模型名，互不干扰。

## 地址自动发现

- Zotero 数据目录：读 `<APPDATA>/Zotero/Zotero/Profiles/*/prefs.js` 的 `extensions.zotero.dataDir`（需 `useDataDir=true`），否则 `<HOME>/Zotero`。
- Obsidian 库：读 `<APPDATA>/obsidian/obsidian.json`，优先 `open:true` 的库；单库时直接用；多库且都未打开则报歧义，由用户指定。
- 两处都可被配置项覆盖。本机实测：Zotero → `E:\Zotero-Database\Papers`（sqlite 与 storage 均存在），Obsidian → `E:\Obsidian-Database`。

## 命名规则（library）

- **主 PDF**：附件文件名被 Attanger 按 `{firstCreator} - {year} - {title(≤100)}` 重命名者；判定用文件名，不用 Zotero 的 title 字段。多份命中取页数最多者；都不匹配时回退 `bestAttachment` 并标 `needs_attanger`。
- **主笔记名** = 主 PDF 文件名去扩展名。
- **补充材料** = `Supplementary - NN - 作者 - 年份 - 标题`，`NN` 在条目内从 `01` 递增，PDF 解析结果与文本类文件副本共用同一序号空间。
- **视频**（mp4/avi/mkv/mov/webm/flv/wmv/m4v/mpg/mpeg/3gp/rmvb/ts）一律跳过：不复制、不解析、不登记。
- **图片** = `p<页码3位>-fig<序2位>.png`，落 `figures/<笔记名>/`，笔记内用库内绝对 wikilink 引用。

## 图片能力（实测）

| 页面类型 | 取图方式 | 结果 |
|---|---|---|
| 数字页（有文本层） | `page.get_image_info(hashes=True)` + `doc.extract_image` | 原生像素 + 精确版面框，图注取自版面 `caption` 块，一对一配对 |
| 扫描页（整页栅格） | 整页渲染兜底 | 每页一张整页图 + `> 原页：[[<PDF>#page=N]]` 回链 |

**已补齐**：扫描页改用 **DocLayout-YOLO**（`doclayout_yolo` + torch CPU，权重 `doclayout_yolo_docstructbench_imgsz1024.pt`，约 40 MB）在整页栅格上做版面检测，按 `figure` / `table` / `isolate_formula` 区域裁剪；这一步不再依赖 `pymupdf.layout`（它对纯图像页返回 0 块，仅适用于文字块级排序）。OCR 文本由本地视觉模型（deepseek-ocr / olmocr2）逐页提供，不使用任何云端解析服务。

## 解析与向量化（library）

一条 PDF 走三步，每步都能单独跑、单独重跑：

| 步骤 | 脚本 | 做什么 |
|---|---|---|
| 取证 | `py/doc_extract.py` | 逐页取文本层；低于 40 字符的页交给本地视觉模型 OCR。OCR 结果按 `(PDF sha1, 页号, 模型, 提示词, DPI)` 缓存，中断可续跑，换模型不丢旧活 |
| 分块 | `py/chunk.py` | 页内分块**永不跨页**（引用页码才准）；先删页眉页脚（跨页高频短行）、拼回断行、识别章节标题，标题作为独立元数据前缀嵌入 |
| 嵌入 | `py/embed.py` | 调 Ollama `/api/embed` 批量嵌入，L2 归一化后写入 `04Embedded-vector/<模型>-<维度>/`，`vectors.f32` 原始 float32 可直接续写/原地覆盖 |
| 检索 | `py/search.py` | 余弦相似度 + 少量字面命中加成（专有名词、模型名、DOI 命中才该赢），输出带引文行的片段 |

索引目录布局（在库内，可随库迁移，删掉可重建）：

```
04Embedded-vector/
    docs.jsonl                    条目清单：docId/PDF/笔记/citekey/指纹
    bge-m3-latest-1024/
        meta.json                 模型、维度、块数、时间戳
        chunks.jsonl              每块一行，行序 == 向量行序
        vectors.f32               float32 原始字节，L2 归一化
```

- **增量**：`docs.jsonl` 记 PDF 的 `size+mtime` 与内容指纹，没变就整篇跳过，连哈希都不算；同一篇内容真变了则 `--replace-doc` 先删旧行再写，不留孤儿向量。
- **换模型**：新开一个 `<模型>-<维度>/` 目录，旧索引原样保留可回退。
- **引用形态**：`[[02Literature/…笔记]] · p.12 · [@citekey]`；citekey 来自 Better BibTeX 写进条目 `extra` 的 `Citation Key`，还没建立镜像时退化为 PDF 名。
- **无界面重建**：`scripts/build-index.mjs` 只走文件系统发现 `storage/<附件键>/`，不读 `zotero.sqlite`，用于首次建库或换模型后重建。

## 文献工具与命令

| 工具 | 作用 |
|---|---|
| `lit_search` | 本地向量检索，返回可直接引用的片段 |
| `lit_index` | 增量建索引（可 `only` 指定若干篇、`force` 强制重跑） |
| `lit_sync` | 按 Zotero 现状刷新镜像（主笔记 / 图片 / 补充材料），随后自动补索引 |
| `lit_pause` / `lit_resume` | 暂停/恢复自动更新；暂停期间只累计变更，恢复时一次排空 |
| `lit_models` | 列出本机 Ollama 的视觉模型与嵌入模型，供配置卡选择 |
| `lit_doctor` | 自检 python / Ollama / 模型 / 索引 / 运行时目录 / 版面权重 |
| `lit_status` | 暂停状态、索引规模、待 OCR 页数、触发方式 |

对应命令：`/lit status|sync|index|search <词>|models|doctor|pause|resume`。

补两条边界：文献同步依赖 dsh-zotero 的 **library 组件**（`ctx.zoteroLibrary`）读取条目元数据；该组件未启用时，索引与检索照常工作，只有镜像同步会明确提示去启用。镜像同步只在笔记里的 `<!-- ls:begin -->` … `<!-- ls:end -->` 受管区块内改写内容，区块之外你写的东西永远不会被动；删除一律进 `.trash/`。

## govern 功能

- 监听 `00Projects/<项目>/日志/*.md`
- 项目概况和日志自动化只读
- 从新日志中抽取长期知识候选
- 检索 `01Knowledge`
- 判断：重复 / 证据补充 / 内容补充 / 内容修正 / 替代 / 冲突 / 新知识
- 生成完整 Change Plan
- 第二次独立校验
- 自动追加来源证据
- 真正重构已有知识
- 自动创建新知识
- 来源日志清空或删除后重新核对引用页；唯一失效来源的知识可恢复归档
- 写前快照、写后验证、失败回滚
- 冲突和不确定事项转人工治理
- 治理 Markdown 保存即处理人工决定；重新生成计划、独立校验、事务写入并闭环
- 同一目标的治理问题语义去重，累计跨日志来源与观察历史；已解决问题再次出现建立关联的新事项
- 项目完成后执行 Final Sweep 查漏
- 首次基线 + 月度只读健康检查

## Desktop 安装

DeepSeek Harness Desktop：

`插件 → 添加插件`

在最上面的插件输入框填写本目录绝对路径，例如：

`D:\path\to\vault\.dsh\plugins\knowledge-evolution-plugin`

安装源保持默认。

## 数据边界

- `00Projects/`：人工维护，自动化只读
- `01Knowledge/`：系统维护的长期知识
- `.dsh/skills/`：唯一治理规则源
- `.dsh/runtime/history/`：真实知识变更历史
- `.dsh/runtime/conflicts/`：待人工治理事项
- `.dsh/runtime/health-check/`：只读健康检查报告
- `.dsh/runtime/ingest/`：按日志保存来源指纹、候选处理进度、失败原因和执行结果
- `.dsh/runtime/knowledge-archive/`：唯一来源失效后撤回的完整知识原文，可按事务历史恢复
- `.dsh/runtime/history/pending/`：落盘前的事务快照；重启时根据实际文件状态补齐历史，外部修改不会被恢复程序覆盖

## 自动进化行为

正常书写 `00Projects/<项目>/日志/*.md` 即可。日志正文不要求固定章节、句式、语言或领域标记。系统先识别长期知识和证据，再比较已有知识，决定忽略、补充证据、重写、新建或人工治理。

已处理日志被删减或更正后，系统还会核对引用该日志的知识页。剩余内容即使被判为重复，旧知识中的失据断言仍会进入来源核对；修订版通过独立逐条校验后才写入，不确定时转人工治理。摄入状态中的 `source_audit_fingerprint` 标记已核对的日志和知识页版本；旧完成状态缺少该字段时会补做核对。

日志内容被清空或整份日志被删除时，系统从首次观察到失效起等待稳定宽限期（默认 60 秒）。若某知识页仅引用这一份失效日志，确认项目目录、来源和知识页版本未变化后，将原文移到 `.dsh/runtime/knowledge-archive/`，在 history 记录可恢复的 `ARCHIVE_KNOWLEDGE` 事务，并闭环此前同一空来源的无证据待办。已有人工决定不会被自动撤回覆盖。多来源知识由模型根据剩余原始日志生成修订，再逐条独立校验；无法证实时保留知识并标记 `awaiting_review`。多篇日志或整个项目目录同时消失时标记等待状态，暂停批量归档，以免把同步或目录移动误判为人工删除。

启动时及每分钟补扫日志，处理停机期间或文件事件遗漏的变化。首次启用时，没有处理指纹的已有日志也会进入正常进化流程，可能产生模型调用和符合治理规则的知识更新。完成指纹包含日志、项目概况和治理规则；未变化且完成的日志跳过模型调用。失败任务按退避重试，候选进度按项保存，后续补扫或重启可以续跑。此恢复是至少一次处理；进程恰好在写入成功与候选进度保存之间中断时，候选可能再次判断。

同一知识库的日常候选、Final Sweep 与人工治理执行共用判断队列，依次完成检索、关系判断、Change Plan、Validation 和写入。模型等待期间外部知识变化会触发重新判断。新建使用不可覆盖的文件发布，重写与证据补充检查目标版本，回滚前确认文件仍是本事务写入的版本。外部编辑器不参与内部队列，因此本插件不宣称跨进程强事务隔离。

Final Sweep 对多批次项目先分别提取候选与带原文证据的观察线索，再进行一次跨批次综合。跨批候选必须引用至少两个批次、且在观察阶段已展示的原文证据，随后仍走正常的 Relation、Plan、Validation 与事务写入。候选置信度下限与日常摄入一致。项目概况、日志或治理规则变更后会重新查漏；处理中规则变化会中止旧计划。跨批综合仍依赖模型发现有价值的线索，大型项目的线索上下文需要在真实 Harness 中验证。

日常摄入、Final Sweep 与人工治理在任务开始时读取当前治理规则；写入前发现规则改变会停止本次旧计划。损坏或类型错误的配置文件会停止插件自动流程，治理记录结构损坏会停止队列扫描并保留原文件供修复。月度健康检查从基线月份起补做最早缺失的月份，来源检查同时识别 Wiki 与 Markdown 链接。

语义写入必须取得明确的独立校验 `pass`。`minRelationConfidence=0.8`、新建置信度要求与每个 submit 最多 3 次保持原值。子目录知识仍参与检索，命中后转人工治理；自动写入范围仍为 `01Knowledge` 下单个 Markdown。

来源行应使用 Obsidian Wiki 链接，例如 `[[00Projects/项目名/日志/日期|日期日志]]`。新写入文档必须含可点击的来源链接，普通文本路径不算有效链接。旧页中的裸路径仍参与来源删改核对。校验器报告任何未解决风险时不能同时放行写入；普通更新自动完成，冲突和证据不足时的人工治理入口仍保留。

小知识库会比较全部页面；大知识库仍采用字符 n-gram 排序召回，尚不是向量语义检索。Relation 和 Validation 的真实性能需要在真实模型下持续评估，自动化测试中的模型返回值只能验证处理链路。

### Relation confidence 与检索范围

Relation confidence 的唯一含义是“当前候选与现有知识之间属于所选 relation 的确定程度”。单一项目、单篇日志、来源少、证据成熟度或权威性、是否足以自动写入、Validator 是否可能通过，均不能单独成为扣分理由；这些属于后续 Plan / Validation / governance。真实的关系歧义（例如 extension/refinement 两可、replacement/conflict 难分、潜在承载页面未充分召回、候选主题边界不清）仍允许低置信度，不为通过阈值抬分。

候选具有长期复用价值、检索已完成、没有现有页面能在不改变主题的情况下承载候选，即符合 new_knowledge 分类条件。单来源不等于关系不明确，也不等于证据已经足够写入。现有链路保持：`new_knowledge confidence >= 0.9 → CREATE Plan → 独立 Validation → 仅 pass 写入`。

日常进化与 Final Sweep 共用的检索链路向 Relation 提供程序生成的范围元数据，并在 relation 结果中保留 retrieval_metadata 供追溯：

```json
{
  "total_knowledge_pages": 0,
  "scanned_or_retrieved_pages": 0,
  "retrieval_mode": "full_corpus",
  "corpus_complete": true,
  "page_content_complete": true,
  "truncated_pages": []
}
```

总页数沿用现有扫描范围：`01Knowledge` 下非模板 Markdown，包含子目录页面。页数不超过 `smallCorpusBroadLimit`（默认 25）时全量比较；空知识库也已完成全量检索，不存在未知的未召回页面。大库 top_k 则如实报告总页数、召回页数与是否完整；零命中不等于总页数为零。正文截断通过单独字段披露，不能把页面集合完整误解成全文完整。

occurrence_count 经检查不参与证据强度或自动执行判断，只表示治理 observation 接收累计次数（包含重复投递）。它不代表独立证据数；统计独立支持时应按来源路径得到 unique_source_log_count、按项目目录得到 unique_project_count，同一日志的多个候选不能算多个独立来源。这两个名称说明统计口径，不是本轮新增的治理记录字段。

## 人工治理入口

继续使用 `.dsh/runtime/conflicts/`，但它是所有人工事项的 governance queue，不限于 conflict。新记录成对保存 JSON 与 Markdown；旧版文件名和 review_id 继续可用，不批量迁移既有数据。插件在 Harness 工作区的独立会话中先生成当前方案并独立校验，再显示候选、证据、校验意见、目标路径、当前正文和**完整拟写入正文**。选择“批准上述内容，仅本次写入”“暂缓处理”“不纳入知识库”，或用“其他”要求修改方向。修改方向会重新生成方案并展示，不能直接写入。批准时绑定已展示正文的 hash、来源、知识库版本和治理规则；执行器不再重新生成正文，任何绑定内容变化都使批准失效。无 UI 应答者时事项保留在 Markdown；此入口仍采用原有“审批方向后重新规划”语义。也可以在 Obsidian 或编辑器打开对应 Markdown，只编辑 Frontmatter 的 `decision`、`decision_note` 并保存：

```yaml
---
status: pending
review_id: "系统生成的 ID，勿修改"
decision: custom
decision_note: |
  在原有知识页内落实我的最终治理方向，
  保留其他仍有效的结论并列明来源。
decided_at: ""
resolved_at: ""
---
```

| decision | 行为 |
| --- | --- |
| 空值 / `defer` | 保持 pending，不改知识、不调用计划生成器。 |
| `keep_current` | decision_note 必须填写保留理由；不改知识，记录时间、理由及 NO_OP，标记 resolved。 |
| `approve_candidate` | 确认候选方向；依据累计原始证据与当前知识重新生成 Change Plan，经独立校验 pass 后事务写入、写后验证及 history，再 resolved。 |
| `approve_exact` | 仅由 Harness 卡片写入，绑定卡片展示的目标与完整正文；再次校验通过且所有版本指纹未变化时执行该方案，不重新生成正文。手填此值而无绑定方案不能写入。 |
| `custom` | decision_note 必填；用自然语言指定最终方向，其余流程同 approve_candidate。 |
| 其他值 / 必填说明缺失 | 不修改知识，记录 last_error，保持 failed_retriable。 |

Harness 卡片批准的是展示的单次写入方案；Markdown 的 `approve_candidate` / `custom` 批准的是语义方向。两条路径均须经独立 Validator 检查来源、授权范围、文档、路径、hash 和写入安全；不通过则不执行，也不另建重复治理事项。`minRelationConfidence=0.8`、`minCreateConfidence=0.9`、每个 submit 最多 3 次未改变。

状态机：`pending → processing → resolved`；失败进入 `failed_retriable`，重试重新进入 processing；清空 decision 或选择 defer 回到 pending。执行成功保存 `resolution`、`final_action`、`history_id`（知识变化时），以及 `decided_at`、`resolved_at`。JSON 是系统状态权威，手工把已 resolved 的 Markdown 改回 pending 不能触发重复执行。

监听有 500ms 防抖、启动补扫与 15 秒补扫。同一个失败决定使用退避重试，最多 3 轮执行尝试（与每个模型会话内的 3 次 submit 不同）。未解决事项获得新的 observation、evidence 或 source_log 后，保留 decision、decision_note、decided_at、decision_history，重置失败预算并回到 pending，由 watcher 自动重试原决定，不需要人工再次改字。重复投递同一 observation 不重置预算：比较候选陈述/主题、去重排序后的来源与证据，忽略投递时间和重新生成的 Plan/Validation 元数据。原失败原因保留在 failure_history；人工也可修改 decision/note 表达新的处理决定。系统自身保存不会绕过退避或重复执行已解决事项。history 保存人工决定与 review_id；即使进程在知识已提交、治理状态未保存时中断，重启可凭事务/history 收据恢复状态而不再改写知识。执行期间人工改变决定或来源/知识变化会中止本次未提交的计划。

### 运行可靠性

所有生成式阶段（candidate、relation、plan、validation、governance-match、Final Sweep 批次抽取与跨批综合、health check）的 `agentLoop.create`、`workspace.attachSession`、`whenIdle()` 各自受统一超时配置约束。超时抛出带 create/attach/session 信息的 `MODEL_STAGE_TIMEOUT`，进入原有失败路径；已创建 Agent 会执行可用取消、submit/restriction 清理与归档。create 尚未返回时不等待其 handle，若之后迟到则单独清理，不能恢复旧任务；迟到的 attach 也会再次清理。归档另有最多 5 秒的等待上限，异常记录警告，不会永久占用 evolution/governance 队列。底层 provider 如果不响应取消，其远端请求不一定立即终止，但过期阶段不会继续进入本插件的知识写入流程。

普通 ingest 在候选抽取前即保存进度，抽取失败也持久化 `failure_count`、`next_retry_at`、`last_error`、`last_failed_at` 和 `failure_kind`。相同 fingerprint 的失败在重试时间前跳过模型调用；超时、Provider/网络、会话创建/连接失败及无法可靠分类的执行错误均视为 transient，指数退避达到最大间隔后持续按最大间隔重试，绝不因累计次数永久 blocked。只有明确的本地进度结构损坏标记 data/blocked；无法解析的原始状态文件保留原样，停止模型调用并报告人工修复，不覆盖损坏数据。日志、项目概况或治理规则内容变化仍会重置新输入的进度和失败预算。旧版未分类 blocked 记录在正常处理时迁移为最大间隔退避，保留已有 checkpoint。普通日志 watcher 每次处理读取当前治理规则，规则修改可在下一次补扫生效。重试不重复抽取已完成的候选。

可在现有 `.dsh/knowledge-evolution.config.json` 中设置以下配置，修改配置后重载插件：

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| modelStageTimeoutMs | 180000 | create、attach、idle 每一段统一 3 分钟上限 |
| ingestRetryBaseMs | 300000 | 持久退避从 5 分钟开始 |
| ingestRetryMaxMs | 21600000 | 单次退避最多 6 小时 |
| ingestMaxFailures | 8 | 仅保留旧配置兼容；不再作为 transient 故障的永久阻断条件 |

普通 ingest 不再叠加 task queue 的内存快速重试；由持久退避与周期补扫决定重试。重载不会清空失败计数或绕过 next_retry_at。本补丁未增加 UI 手工重试入口，也未修改实际配置或 runtime 数据。

### 统一来源真实性校验

普通自动写入和人工治理共用 source-reference validator，并在执行器写入前再次检查：

- CREATE：项目来源只能来自当前 candidate.evidence/source_logs。
- REWRITE：允许当前目标知识原有来源与当前 candidate 来源的并集；可以删除不再适用的旧来源，但不能添加第三方未经支持的来源。
- APPEND_EVIDENCE：系统确定性生成链接，仍校验候选来源及保留来源真实存在。
- 所有保留的 `00Projects` 来源必须安全地位于项目目录内且为真实文件；检查 Wiki 链接（含别名、锚点、省略 .md）、Markdown 链接及完整 Markdown 路径，并记录来源 hash，拒绝处理期间的来源变化。

不存在的额外来源、虽真实但不在允许集合内的来源均不能落盘；人工批准也不豁免。Change Plan 契约同步说明该来源范围。

### 稳定去重与并发

新 MANUAL_REVIEW 先读取同一 target 的未解决事项（包括可重试失败）。只有受限 `knowledge_governance_match_submit` 提交的语义判断可以决定合并：既不比较 fixture 文件名，也不使用主题关键词阈值。不同 target 永不合并；没有既有目标的事项在 null target 组内语义比较。

合并复用 review_id，去重累计 `source_logs`、`evidence`，增加 `occurrence_count`，更新 `last_seen_at`，保留完整 `observations`；用户已填写的决定不会被覆盖。同一已 resolved 问题再次出现，保留旧记录，创建新 review_id 并写 `reopened_from`。模型无法合法提交匹配结果时停止该次入队，由上游重试，不跳过匹配盲目创建重复事项。

所有治理读写共用进程内锁，JSON/Markdown 各自原子替换，并通过 `.governance-tx-*.json` 写前日志恢复中断的成对更新。它不是文件系统层面的双文件原子事务；不要手工改 JSON 或删除未完成 journal。进程内并发不会丢累计来源、计数或状态，但多个 Desktop 进程及外部编辑器不受此锁保护。

### 当前限制

- 当前执行权限是指定的单个平铺 Markdown 重写，或无既有目标时创建单页；custom 不能授权自动删除、跨页合并、拆分或子目录写入。无法忠实实现的决定应留在未解决队列。
- CREATE 计划被独立校验转人工时，治理事项保留“无既有目标”语义；人工批准后可重新生成新建计划。
- Markdown 正文为系统生成视图；正式人工输入只来自 decision/note。Frontmatter 支持标量字符串及 `|` / `>` 多行说明，不支持 YAML 数组、对象、标签、别名或重复字段。
- 同目标记录及治理校验上下文尚未分批；大量记录会增大模型上下文与串行等待时间。损坏的治理 JSON/journal 会阻止相关队列扫描，需要人工修复，不能静默跳过后创建重复记录。
- 模型语义匹配与忠实性判断需真实 Harness 验收；自动化测试不证明模型在任意领域的判断正确率。测试使用不同领域/语言的临时输入，业务代码不读取测试数据。

## 通用性原则

业务逻辑只依赖通用治理原则与输入内容，禁止依赖验收主题、关键词、文件名编号、固定结论或预期 relation/action。任何测试样例只存在于测试层。新增规则必须在换成不同领域、不同语言和自由书写日志后仍然成立；不得为了样例通过降低阈值。

## 开发验证

本 Bundle 的 `.ts` 源文件使用可直接执行的 JavaScript 语法，不依赖 TypeScript 转译器。

```sh
npm run build
npm run check
npm test
```

构建先检查语法，再从 `src` 生成 `dist`；检查命令校验源码与产物逐字一致及版本一致。测试只在系统临时目录创建独立知识库，使用模拟 Harness 验证新建、重写、追加、人工治理、重试、恢复、事务和边界，不访问真实 Vault 测试数据。


## Harness 兼容性

Harness 0.1.7+ 使用 Session Format V4，插件注入消息必须使用 producer-owned source kind：

`plugin:knowledge-evolution-plugin`

内部候选抽取、关系判断、Change Plan、校验、治理语义匹配、健康检查和 Final Sweep 都会创建内部 Agent Session。任务结束后这些内部 Session 会自动归档，不再长期显示在工作区侧栏。
