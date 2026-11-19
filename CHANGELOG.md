# CHANGELOG

## 2.3.0 — BibTeX 随同步自动导出；聊天引用气泡 + 右侧栏「文献引用」（2026-11-19）

### 新增：03Reference 的 BibTeX 由插件自动维护
- 镜像同步结束时把 Zotero 全库经 dsh-zotero 的 translator 导出成 BibTeX，原子写入 `03Reference/library.bib`；citekey 来自 Zotero/Better BibTeX，与镜像笔记 frontmatter 一致，`[@citekey]` 直接可用。
- 指纹（ref + citekey + 标题 + 年份 + 来源 + 类型）未变且文件在时跳过导出（`/obsidian sync force` 强制重导）；分批 50 条走 `zoteroLibrary.export`，避免撞 dsh-zotero 的 `maxExportRefs` 上限。
- 只写 `library.bib`，03Reference 下其它 `*.bib` 不删不碰；写失败/旧版 dsh-zotero 无 export/dry-run/被停止 都只降级成摘要，不让同步失败。
- 笔记已有 citekey 但 bib 里找不到时统计 `missingCites`（Better BibTeX 没启用/pin 的预警）。`/obsidian status`、面板、`/obsidian sync` 都会显示引用库条数与更新时间；`vault-check` 的「缺少 03Reference/*.bib」提醒随之消失。
- 新增配置项 `syncBib`（默认开）与设置页开关。

### 新增：文献引用卡片 + 右侧栏「文献引用」
- `lit_search` 改为结构化输出：模型可见文本与旧版**逐字一致**，额外通过 `presentationMeta` 记录 `searchId/query/count/hits`（citekey、笔记路径、页码、章节、摘录）作为 tool result meta；老宿主不支持 `presentationMeta` 时自动退回字符串工具。
- 聊天里 `lit_search` 的工具视图换成「📚 文献检索」卡片：检索词 · 命中数 · 耗时；展开是引用气泡卡片（citekey / 标题 / p.N / 两行摘录），点卡片在右侧打开引用详情，头部可「在侧边栏查看全部」。
- DSH 原生右侧栏新增「文献引用」标签（`dsh-resource://obsidian-citation/search/<searchId>[/<index>]` 资源协议 + `sidebarRightTabs` 类型）：显示本次检索命中列表与单条引用全文、笔记路径、复制路径；DSH 重启后旧 searchId 显示「检索已过期」，提示重新检索。
- 引用检索结果在 host 内存里保留最近 20 次（LRU），供 `/cite` 路由回查；新增 `POST /api/obsidian-knowledge-evo/cite` 路由（ui-ready 标记列 7 条路由）。
- 面板「处理队列」底部新增引用库状态行。

### 工程
- 新增 `tests/bib.test.mjs`、`tests/citations.test.mjs`；扩展 `library-sync`/`library-ui`/`client-module` 断言；测试 305 全绿；版本 2.3.0。

## 2.2.21 — /obsidian 不再改写用户原话；设置页可选库并检测完整性（2026-11-19）

### 修复：`/obsidian <问题>` 看起来像改写了用户提示词
- 旧实现把「文献库问答协议」和用户问题拼进同一条 `source.kind: 'user'` 消息，界面上看起来就是用户自己的提示词被改写、被加了一堆前置说明。
- 现在拆成两条消息：协议以 `source.kind: 'obsidian-library-qa'` 投递（客户端按非 user 来源渲染成可折叠的「注入上下文」行，与 DSH 自己的 agent-instructions / plan-mode 通知同一机制），用户原话原样、单独作为 `source.kind: 'user'` 消息。
- 协议优先用 `agent.inject` 投递（下一步生效、不额外唤醒），命令处理器拿到的 agent 没有 `inject` 时退化为 `steer`，顺序仍是协议在前、原话在后。

### 新增：插件设置页手动选择知识库 + 完整性检测（跨工作区可用）
- 新增 `src/library/vault-check.ts`：用户在设置页指定 Obsidian 库目录时，像 Zotero 校验数据目录一样逐项检测——
  目录存在/可读、`.obsidian/` 库标志、`00Projects/01Knowledge/02Literature/03Reference/04Embedded-vector` 骨架、
  `02Literature` 镜像笔记数、`03Reference/*.bib` 条目数、`.dsh/runtime/library` 运行期状态、
  向量索引一致性（meta 模型/维度/块数、`vectors.f32` 字节数、`chunks.jsonl`、与当前嵌入模型是否匹配）、
  写权限、磁盘剩余空间、Zotero 数据目录。结果分 `ok / warn / error`，error 阻断保存。
- host 新增两条路由：`vault-check`（只读检测）与 `vault-set`（先检测、通过后写进当前库的 `settings-ui.json`）。
- 设置页新增「知识库位置」区块：目录选择器（`uiWorkspace.pickDirectory`，界面没有选择器时提示手输绝对路径）、
  「检测完整性」（逐项报告）、「保存并应用」（检测不通过拒绝保存；保存后提示重新加载插件生效）。
- 换库后插件重新加载即用新库初始化；库路径解析顺序仍是 配置 > 界面覆盖 > `DSH_KNOWLEDGE_VAULT` > 自动发现，
  全部落在绝对路径上，**与会话当前工作目录无关**，所以其它工作区里的会话照样调用同一个从 Zotero 建的知识库。

### 工程
- 新增 `tests/vault-check.test.mjs`（完整库/普通文件夹/缺目录/索引不一致/模型不匹配/相对路径/Zotero 缺目录）与路由级断言；测试 292 全绿；版本 2.2.21。

## 2.2.20 — 统一文献库问答入口：删除 /obsidian-qa，只保留 /obsidian（2026-11-13）

### 变更：一个命令，不再两套
- `/obsidian <问题>` 和 `/obsidian-qa` 功能重叠，删除 `obsidian-qa` 技能（目录已移到 `.dsh/runtime/removed/skills/` 备份，可恢复），只保留 `/obsidian`。
- 原技能里的回答协议内联进 `/obsidian` 投递给模型的 user 消息：先 `lit_search`、最多换 3 个角度、结论先行 + `[[笔记]] p.N [@citekey]` 出处、没命中写“库里没找到”、不编造页码/引文/作者、不触发 `lit_index`/`lit_sync`/`lit_resume` 这类重活、默认 250–500 字。
- 只发 `/obsidian` 不带问题时追问“想问库里的什么？”，不自行选主题。
- 治理技能 `dsh-obsidian-knowledge-evo` 补了「Literature Q&A entry point」说明：问答统一走 `/obsidian`，普通聊天里的文献问题也应优先 `lit_search`。

### 工程
- 测试 285 全绿；版本 2.2.20。

## 2.2.19 — 修复 `/obsidian <问题>` 智能体收不到问题（2026-11-13）

### 根因：命令结果不会进入模型上下文
- DSH 的斜杠命令是「直接面向用户」的：`ctx.commands.register()` 的 handler 返回值只作为命令结果渲染，**不构成模型消息**（见 `@deepseek-ai/dsh-commands` 文档「模型看到的内容」）。
- 旧实现把 `/obsidian 我库里哪篇讲了…` 的剩余输入当成 `/obsidian search`，在本地跑一次向量检索，把命中的原始片段当命令结果打出来；模型从未收到这条问题，于是表现为「智能体识别不到这个问题，也无法回答」。
- 修复：自由文本分支改为构造一条真正的 user 消息，通过命令处理器拿到的 `agent.steer()` 投递给接收命令的 agent（与 `dsh-plan-mode` 的 `/plan <message>` 同一做法）。消息文本明确要求基于本地库用 `lit_search`/02Literature 笔记回答、检索不到就直说、不要编造引文。
- `/obsidian search <关键词>` 仍保留原来的本地检索行为；`status|sync|index|models|doctor|pause|resume|stop` 不变。
- 命令处理器拿不到 agent 上下文时回退为明确报错（并提示可直接在聊天里提问），不再静默只做检索。

### 工程
- 新增 `obsidianQuestionMessage()` 纯函数（消息形状可单测），并加了一条命令装配回归测试（假 `commands` 服务 + 假 agent，断言自由问题走 `agent.steer`、`status` 不走、无 agent 时报错）；测试 285 全绿；版本 2.2.19。

## 2.2.18 — 图版页去噪与灰度出图：封面/章节隔页不再进图库（2026-11-11）

### 修复：封面、章节隔页被当成图版页
- 扫描书每一页都是整页位图，所以“文字少”的页里混着封面（深色照片）和章节隔页（装饰字/线条）。上一版把它们也裁成图，图库白白多出几十张。
- 现在裁图前加两道判断：
  - 整页深色像素 >25%（封面/彩页/雷达屏幕照）→ 跳过；
  - 裁出的包围盒是“扁平长条”（宽 > 高×1.6，且不足页高一半）→ 章节隔页，跳过。
- 实测《雷达环境与电波传播特性》p.1 封面、p.47 章节隔页已不再生成，p.343/p.359 等真正的整页图保留。

### 改进：灰度出图，体积约降四成
- 图版页按灰度渲染（书里的图版基本都是线稿/扫描灰度），PNG 体积实测从 1.1 MB 降到 0.67 MB。

### 工程
- 测试 283 全绿；版本 2.2.18。

## 2.2.17 — 图版页判定放宽：带页眉文字的整页图也能抽出来（2026-11-11）

### 修复：图版页被判成“有正文”而漏抽
- 2.2.16 只挑“OCR 一个字都没有”的页；但扫描书的整页等值线图常在页眉/图例处留下二三十个字（如 `第 5 章 雷达噪声与干扰环境 · 343`），于是这些页被当成正文页，图片一张都没抽出来。
- 现在候选阈值放宽到 **200 字**，再由 `figures.py` 用“页面里是否有嵌入图片”二次确认：有整页位图才裁，只有标题的章节页不会被误裁成图。

### 工程
- 图版页的图注从页缓存的「图 5.13 …」那行取，取不到就留空（不编造）；测试 283 全绿；版本 2.2.17。

## 2.2.16 — 图版页自动切图：整页等值线图/曲线图进笔记（2026-11-11）

### 新增：只对“图版页”切图
- 扫描书里的整页等值线图、曲线图、相图（如《雷达环境与电波传播特性》p.359/377/395）OCR 不出一行字，以前既没有正文、也没有图片，笔记里只剩空白。
- 现在同步抽图时多跑一遍 **图版页裁图**：从页缓存 `pages/<doc>.jsonl` 里挑出「OCR 无正文、且不是已判定空白页」的页，整页渲染后按墨迹包围盒裁成一张图，写入 `figures/<笔记名>/pNNN-page01.png`，并在笔记「图片」区显示为 `第 N 页 图版（整页图）`。
- 裁图算法：72dpi 灰度探针 → 行墨迹合并成内容带 → 只保留主体图面及其紧邻内容带（页眉章节行、页码、页角小图标按 3% 页高间隙自然排除）→ 200dpi 重渲染裁剪，遇到上下两张位图拼成的一张图也天然是完整一张。
- 成本：只处理这些页，单篇通常几秒；不会对整本扫描书跑版面模型（DocLayout-YOLO 约 1.5 秒/页，一本 972 页要 25 分钟），因此不会拖慢全库同步。
- 裁出来的图小于 120pt、或页面上没有墨迹时自动跳过；图版页判定为空也不会产生空图。

### 工程
- 测试 283 全绿；版本 2.2.16。

## 2.2.15 — 图版页不再反复报“OCR 失败”；MinerU 只差几页时自动兜底（2026-11-11）

### 修复：面板常驻“OCR 失败 6 页”
- 扫描书里的整页图版、图谱、隔页，本地 OCR 必然返回空文本。旧逻辑每轮都把它们当失败页重试：`needsOcr` 一直 > 0，队列永远消不掉，面板一直显示“本篇 OCR 失败 N 页，下一轮重试”。
- 现在同一页试满 3 次仍无文本，就判定为 **无文本页**（`source:"blank"`，不产生 chunks、不计 `needsOcr`、不计失败），并写入 pages JSONL；之后每轮直接复用这个结论，不再浪费 17 秒/页重试。
- `pages/<doc>.jsonl` 与合并缓存里都保留 `source:"blank"` 行；MinerU 分支规划页段时会排除这些页，不会再拿它们去请求 MinerU（省额度）。

### 修复：已经 OCR 出的页被重复请求/重复 OCR
- MinerU 分支原来只看本地文本层决定“缺哪些页”，于是上一轮本地 OCR 已补出的页、以及已判定空白的页，会被再次交给 MinerU / 再次 OCR。
- 现在规划页段前会合并 `pages/<doc>.jsonl` 的已有文本与空白结论，只请求真正缺的页。

### 改进：MinerU 只差几页时自动用本地 OCR 补，不再弹气泡
- 缺文本页 ≤ 20 页（整页图版/图谱很常见）时，自动用本地 OCR 只补这几页，然后继续分块/嵌入；不再为 1~3 页打断用户点“是/否”。
- 超过 20 页（多半是整段正文没解析出来）才弹气泡让用户决定整篇改走本地 OCR。
- “是”的本地 OCR 覆盖按篇生效：`kind=failed` 只对出问题的那一篇切本地 OCR，额度/Token 问题才整轮切换——避免为了补 1 页把后面 972 页的扫描书整本本地 OCR（上次跑了 5.5 小时）。

### 工程
- 测试 282 全绿；版本 2.2.15 已推送 Gitee。

## 2.2.14 — 气泡点了“是”不再消不掉；等待确认期间不再被事件同步打断（2026-11-11）

### 修复：MinerU 确认气泡点“是/否”后消失不掉
- 旧逻辑在 `/act` 里先看 `busy`：等待确认期间若正好有 Zotero 文件事件触发的同步在跑，点“是”只会回一句“当前有任务在跑，请稍后再确认”，气泡原样留着，看起来像点不动。
- 现在确认气泡优先于 busy：有 `pendingDecision` 就允许回答，清空气泡、落盘“本次改用本地 OCR”；若确实有任务占着锁，等它结束后自动续跑索引（`autoResumeIndex`），不需要用户再点一次。
- 面板端先本地收起卡片（按 `prompt.at` 记已答），POST 失败才放回来；不会再出现“按钮点了气泡还在”的假死。
- 等待确认期间 `onEvent` 只累计变更次数、不启动同步；`runSync` 也不顺手跑索引，避免把刚弹出的气泡清掉或占住锁。

### 修复：解析失败气泡里的额度文案
- `kind=failed` 不再显示“今日剩余 x 页（上限 0 页/天）”：解析失败不是额度问题。额度类气泡在未设上限时显示“未设每日上限”。

### 工程
- 落盘的“本次改用本地 OCR”覆盖带 10 分钟时效，过期自动失效，避免很久以后手动开始任务时莫名全走本地 OCR。
- 测试 281 全绿；版本 2.2.14。

## 2.2.13 — 修正“375 篇”轮次显示；本地 OCR 兜底不再重跑整本书（2026-11-10）

### 轮次显示
- 面板里的 `本轮第 x/375 篇` 改名为 **`全库扫描 x/375 篇`**：375 是本轮扫描的全库篇数（绝大多数秒跳过），真正要处理的只有 `待办第 j/8 篇`。避免误以为“整个库都要 OCR”。

### 本地 OCR 兜底只补缺页
- 从 MinerU 失败切本地 OCR 时，原来只读 `pages/<doc>.jsonl`；该文件可能因上次中断只写了一部分，导致把整本 955 页的书重新 OCR（实测跑到 721/955、约 1.8 小时）。
- 现在先把 `pages/<doc>.jsonl` 与 `mineru-cache/<sha1>/*.content_list.json` 里的页文本合并成临时 JSONL，再传给 `doc_extract.py --existing`：MinerU 已完成的页直接复用，只 OCR 真正缺文本的页。

### 工程
- 测试 279 全绿；版本 2.2.13 已推送 Gitee。

## 2.2.12 — 按 Zotero 集合分类镜像（2026-11-10）

### 修复：镜像落位不再按条目类型硬分
- 旧逻辑按 `itemType` 分：book/thesis/manuscript 一律进 `01Knowledge`，导致 808/Clutter 下的硕士论文被混进 Knowledge 区。
- 现在按 **Zotero 集合树** 落位（`zotero.browse(kind:'collections')` 递归取路径）：
  - 集合路径以 `Knowledge` 开头的条目 → `01Knowledge/`（Knowledge 区，不再多套一层 Knowledge 子目录）；
  - 其它条目 → `02Literature/<集合路径>/`，例如 `02Literature/808/Clutter/《雷达杂波建模与评估方法研究》.md`；
  - 无集合的条目 → `02Literature/` 根目录。
- 笔记 frontmatter 新增 `collections: [...]`，受管区「元数据」新增「分类：808/Clutter」，分类样式可见。
- 迁移：下一轮同步会把已存在的旧笔记按 `previous.notePath` 原位移动到新目录；只更新笔记路径/元数据，**不重嵌向量**；跨 zone 移动的（如硕士论文从 01Knowledge 到 02Literature）会重抽一次图片。
- `startCheck` 检测到旧记录没有 `collections` 字段时强制先同步，避免「点开始只跑索引、分类不迁移」。

## 2.2.11 — 空白页自动判定，不再误报“MinerU 无法解析”（2026-11-10）

### 问题
- 扫描书的章节隔页、装订背面是真空白页，MinerU 正确地不返回文本；旧逻辑把它们当成“MinerU 无法完成”，对空白页也弹“改用本地 OCR”——本地 OCR 同样只能得到空文本。

### 修复
- 新增 `py/page_ink.py`：低 DPI 灰度渲染指定页，计算墨迹占比。
- MinerU 缺文本页中，墨迹占比 < **1%** 的判为空白页：写入页记录 `source: "blank"`，不算 `needsOcr`、不产生 chunks、也不再弹卡。
- 只有**有墨迹但仍缺文本**的页才按 `kind=failed` 弹本地 OCR 确认卡，消息里会注明“另有 N 页空白页已自动标记”。
- 对 bge-m3 向量库无影响：空白页不生成向量块，只更新该篇的提取元数据；已索引的其它文档完全不重嵌。

## 2.2.10 — 只要 MinerU 没补齐请求的页就弹确认卡（2026-11-10）

- 上一版只有在“请求的页**全部**没有文本”时才弹失败卡；如果 MinerU 只补了一部分、仍有页缺文本，就会静默停在待 OCR。
- 现在改为：**只要请求的页里还有一页没有文本**（`missingRequested.length > 0`），就抛 `kind=failed` 决策，弹与额度卡同一个内联卡片：
  - 是 → 本地 Ollama 只补缺页（复用已有页文本）后继续建索引；
  - 否 → 保持空闲，不启动本地 OCR。
- 这样「待 OCR 52 页」不会再静默循环；每次运行到缺页都会明确询问一次。

## 2.2.9 — 修复待 OCR 页不重试、MinerU 失败卡片不出现（2026-11-10）

### 根因
- `indexDocument` 判断提取缓存可复用的条件没有看 `needsOcr`：上一遍仍有缺文本页的文档被直接复用旧结果，既不重新调用 MinerU，也不会触发任何确认卡。表现为：点「开始/继续任务」6 秒跑完 8 篇、MinerU 额度不动、`待 OCR 52 页`永远在，但**额度卡/失败卡都不出现**。

### 修复
- `reusable` 增加 `needsOcr === 0` 条件：仍有缺文本页时必须重新走提取，让 MinerU 真正去补这些页。
- MinerU 请求的页**一页文本都没返回**时（空白页/纯图表页），也按 `kind=failed` 弹确认卡，与额度卡使用同一个内联卡片组件与样式：
  - 是 → 本地 Ollama 只补缺页后继续建索引；
  - 否 → 保持空闲，不启动本地 OCR。
- 解析异常、页数/体积超限、网络/服务端错误仍走同一张失败卡（2.2.8 逻辑）。

### 工程
- 测试 279 全绿；版本 2.2.9 已推送 Gitee。

## 2.2.8 — MinerU 失败时询问是否改用本地 OCR（2026-11-10）

### MinerU 解析失败不再判整篇失败
- MinerU 的解析失败、文件过大、页数超限、网络/服务端错误，现在都会转成 `kind=failed` 的确认卡（不再直接记“失败 1 篇”）：
  - **是，改用本地 OCR 继续**：本次任务切到本地 Ollama，只对仍缺文本的页跑 OCR，然后继续建索引。
  - **否，保持空闲**：不启动本地 OCR、不启动任务，也不改动自动同步开关（与额度/Token 的“否=停止并暂停同步”不同）。
- 本地 OCR 只补缺页：`doc_extract.py` 新增 `--existing`，复用已有页文本（MinerU 已完成的页原样保留），不会把整本书重新 OCR。

### 工程
- `promptView` 支持 `kind: failed`；确认卡标题/按钮/提示按失败或额度分别措辞。
- 测试 279 全绿；版本 2.2.8 已推送 Gitee。

## 2.2.7 — 开始前先告知“没有新文献”；无 OCR 时隐藏 OCR 区块（2026-11-10）

### 开始/继续任务：先告知，再决定跑什么
- 点击时先做一次轻量检查（`listItems limit=1` 比总数 + 本地待办），不再无条件跑 90 秒同步：
  - 没有新文献、也没有待索引/待 OCR/被打断的任务 → 直接提示「没有新文献，也没有待办任务（已索引 375 篇）」，不启动任务。
  - 没有新文献但有索引/OCR 欠账 → 跳过同步，直接继续建索引，提示「没有新文献；已开始：建索引（…）」。
  - 有新文献/删除/暂停积压 → 先同步再建索引。
- 新增 `controller.startCheck()` 与 host 轻量检查；`start` 动作按检查结果选择 `start` 或 `index`。

### 界面：没有 OCR 工作时隐藏 OCR 区块
- `待 OCR 页 = 0` 且从未做过 OCR 时，隐藏「OCR 进度」「OCR 已完成页数趋势」以及队列里的「待 OCR / OCR 预计剩余」两行，给侧边栏腾空间；一旦出现待 OCR 页会自动恢复显示。

### 工程
- 测试 279 全绿；版本 2.2.7 已推送 Gitee。

## 2.2.6 — 「开始/继续任务」先补镜像；镜像分母排除无 PDF 条目（2026-11-10）

### 修复：关机期间新增的文献不会出现在镜像里
- 2.2.4 起启动不再自动同步。若新文献是在 DSH 关闭期间加入的，启动后没有 Zotero 文件事件，就不会自动镜像。
- 「开始/继续任务」现在会**先跑一次同步补镜像，再继续建索引**（新增 host 动作 `start`；同步阶段用 `index:false` 避免重复建索引）。点一次按钮即可把新文献带进来。

### 界面：镜像分母不再包含“没有 PDF”的条目
- 之前显示「已镜像 344 / 共 345 篇」，那 1 篇是 Zotero 里的 `blogPost`（如 *IYPT 2025 problems*），没有 PDF、按设计永远不镜像。
- 现在分母只算可镜像条目：显示「已镜像 344 / 共 344 篇」，另给提示「1 篇条目没有可用 PDF，已跳过镜像（不是待办）」。

### 工程
- 新增 `runStart`（sync → index）与 `start` 动作、`act.start` 文案；测试 279 全绿。
- 版本 2.2.6 已推送 Gitee。

## 2.2.5 — 修复大表格/LaTeX 分块导致建索引永久失败（2026-11-10）

### 根因
- Ollama（llama.cpp）的物理批大小是 **2048 token**。`embed.py` 之前把输入截到 3000 字符，密集的表格/LaTeX 分块能到 **2166 token**，服务端直接返回 `input too large` 拒绝整批。
- 批次失败后 `embed.py` 仍把该批分块写进 `chunks.jsonl`，但 `vectors.f32` 没有对应行 → 索引行数与向量数错位；同时返回 `ok:false`，整篇文档被判失败。下一轮 `repair()` 修剪后用同样内容重试，同一个分块再次超限——所以《计量技术基础》每次都在同一处失败、永远建不完。

### 修复
- `MAX_INPUT_CHARS` 3000 → **1500**（给 2048 token 留余量）。
- 批次失败时逐条降级重试（输入再截到 700 字符），只放弃真正无法嵌入的极端分块；失败分块**不再写入** `chunks.jsonl`，保证行数与向量数一致。
- `embed.py` 写完后 `ok:true` 并回报 `dropped` 数：个别分块放弃不再让整篇文档无限重试。
- `runIndex` 失败时返回真实原因（如「失败 1 篇：JATBDLHL python 报告失败」），面板不再只显示“未知错误”。
- 已修复当前索引错位：`vectors.f32` 51,061 → 50,805 行，`meta.json` count 同步为 50,805。

### 工程
- 测试 279 全绿；版本 2.2.5 已推送到 Gitee。

## 2.2.4 — 命令统一为 /obsidian、启动不再自动开任务、只保留两对按钮（2026-11-08）

### 命令：`/lit` → `/obsidian`
- 插件命令注册名改为 `obsidian`：`/obsidian status|sync|index|search <词>|models|doctor|pause|resume|stop`。
- 不写子命令、直接输入问题（如 `/obsidian 我库里哪篇讲了眼动追踪`）会当作本地检索，避免 `/lit`、`/obsidian` 两套入口。
- `lit_*` 工具名保持不变（模型调用仍在用）；README、界面契约、笔记里的检索提示都改成 `/obsidian`。

### 启动行为：不再自动跑同步/索引
- `autoSyncOnStart` 默认改为 **false**：DSH 启动后不会自动补跑同步，更不会自动接着跑 OCR/向量化；只有 Zotero 文件事件触发或手动点「开始/继续任务」才跑。
- 仍保留该开关，想要“启动补跑一次”的用户可以自己打开。

### 界面：只保留两对按钮
- 自动同步：暂停 ⇄ 恢复，一个按钮。
- 任务：开始/继续 ⇄ 停止，一个按钮（停止后显示「正在停止…」，完全停下才切回开始）。
- 删除「上次动作」失败时的「重试」按钮，面板上不再出现第三个操作按钮；失败原因仍显示在结果行里。

### 工程
- 测试 279 全绿；版本 2.2.4 已推送到 Gitee。

## 2.2.3 — 修复 MinerU 确认气泡锁死 + 无 PDF 条目不阻塞建索引（2026-11-08）

### 严重修复：额度/Token 确认弹窗点击无反应、聊天界面被遮住
- 确认弹窗原来用 `position:fixed` 全屏遮罩：在 betterSidebar 的层级/指针事件组合下会出现「按钮点了没反应、整个应用被盖住、回不到聊天」。现在改为**面板内联确认卡**，不再创建全屏遮罩，聊天永远可用；按钮点击失败也不会锁死界面。
- 客户端所有 POST 增加 **20 秒超时**：宿主请求挂住时按钮不会永远停在「处理中…」，超时后报错并恢复可点。
- 确认卡内的「是/否」按钮改为显式闭包调用，并在处理中显示「处理中…」。

### 修复：开始/继续任务只跑同步、索引永远不继续
- 「没有可用 PDF」的 Zotero 条目（`skippedNoPdf`）不再计入「待镜像」：队列警告不再永远消不掉（改为提示“N 篇没有可用 PDF，已跳过镜像”）。
- 「开始/继续任务」改为**优先继续索引**：有索引欠账时直接跑建索引；只有索引欠账为 0 时才做同步。修复“每次点开始只跑 58–68 秒同步、被停止的文献一直不继续向量化”的问题。

### 工程
- 新增 `queue.mirrorNoPdf` 与测试；测试总数 279 全绿。
- 该版本起每次验证后同步推送到 Gitee `origin/master`，可从远程仓库安装固定版本。

## 2.2.2 — 全库计数不再缩水、图注识别默认关、KPI 改成 x/总数（2026-11-08）

### 修复：同步到一半时「全库文献」只有 1 篇
- `indexDocs()` 原来"有镜像记录就只返回镜像记录"。2.2.1 改成逐篇增量落盘后，同步到第 1 篇时 `state.docs` 只有 1 条，面板和建索引就都以为全库只有 1 篇。现在**始终从 Zotero `storage/` 发现全库**，再用镜像记录补标题/作者/笔记路径；同步中途也显示 371 篇、已镜像 1/371。
- 同时修掉"中途点『立即建索引』只索引已镜像的那几篇"的隐患。

### 修复：图注识别（pymupdf.layout）把镜像拖到分钟级/篇
- `figures.py` 对每个数字页都跑 `pymupdf.layout` 版面模型，CPU 上约 2–3 秒/页：实测 333 页的 IEEE 标准跑了 12 分钟还没完，镜像队列整条被它堵住。
- 新增 `--captions` 开关与设置 `figureCaptions`（默认 `false`）：默认只抽内嵌图片、不识别图注；需要图注时在「解析」组打开。
- 实测同一份 333 页标准，关图注后整篇抽图 **25.5 秒**（仍是 228 张内嵌图的正常开销）。

### 界面：进度改成 x/总数
- KPI 卡片改为「已镜像 {n} / 共 {total} 篇」「已索引 {n} / 共 {total} 篇」。
- 队列标题改为「全库 371 篇 · 已索引 12/371 篇 · 已镜像 12/341 篇」，不再出现只有绝对数、看不出占比的情况。
- 镜像分母用**上一次同步实际扫到的 Zotero 条目数**（341），而不是 storage 目录里的 PDF 数（371）：storage 里会多出没被条目引用的 PDF，拿 371 当分母会让「已镜像」永远差 30 篇。

### 修复：长任务里笔记一直显示「未索引（排队中）」
- `buildIndex` 新增 `onDocIndexed` 回调：每篇索引完立刻刷新该篇笔记的「索引状态」块。旧实现只在整轮结束（可能几小时后）统一刷新，期间所有已完成文献在 Obsidian 里都像没解析完。
- 若本轮被停止，已完成篇目的状态块也不会再丢失（下次运行时该篇会跳过或重跑，状态随之更新）。

### 界面：按钮收敛成两对（2026-11-08）
- 自动同步：`暂停自动同步` ⇄ `恢复自动同步` 合并为一个按钮，按当前是否暂停切换文案。
- 任务：`开始/继续任务` ⇄ `停止当前任务` 合并为一个按钮。点「停止」后按钮显示「正在停止…」并禁用，**直到 `busy` 与 `progress` 都确认任务真的结束**才切回「开始/继续任务」，不会出现“点了停止但任务还在跑、按钮已经变成开始”的状态。
- 删除独立的「立即同步」「立即建索引」按钮：空闲时点「开始/继续任务」会自动判断该做哪一步（镜像缺就同步，索引缺就建索引，都已就绪就做一次增量同步）。
- 相关提示文案同步改为指向「开始/继续任务」。

### 工程
- 新增测试：同步中途 state.docs 只有 1 条时 `queue.totalDocs` 仍为 371、`mirrorMissing=370`；`figureCommand` 默认不带 `--fallback-page/--captions`。测试总数 278 全绿。

## 2.2.1 — 镜像提速、停止不丢进度、Token 90 天有效期（2026-11-08）

### 修复：镜像同步慢得不正常（分钟级/篇、图库 GB 级）
- `figures.py --fallback-page` 原本**无条件开启**：扫描版页没有内嵌图，等于每页渲染一张 150dpi 整页 PNG；实测 2 篇就产出 71 MB / 398 张，单篇镜像被拖到分钟级。现默认关闭（新设置 `figurePageFallback`，默认 `false`），只抽内嵌图片；确实需要整页图时在「解析」组打开。
- `state.docs` 改为**每篇镜像完立即增量落盘**：中途「停止」或进程退出不再丢弃已完成的记录。旧实现只在整轮成功结束时整表写回，停在 5/371 时 `已镜像` 永远是 0，下次又从第 1 篇重新抽图。
- 修复「页内停止」不打 `stopped` 标记的问题：扫描不完整时不会再误走整表替换（否则会清掉未扫到条目的镜像记录）。

### 修复：ETA 被单页异常耗时放大
- OCR 速率优先级改为：跨运行中位数 → 本次运行平均 → 最近一页耗时；只有最后一个来源时，面板把行标改成「最近一页耗时」。此前把一页 238.5 秒的表格页当均值，直接显示「9.2 天」。

### 新增：MinerU Token 90 天有效期
- 保存 Token 时记录 `mineruTokenSetAt`；JWT 可解析就用真实 `exp`，否则按官方 90 天有效期估算，并标注「估算」。
- 设置页提示「官方 Token 有效期为 90 天」；清除 Token 时一并清除保存时间；`mineruTokenSetAt` 不接受客户端伪造。

### 工程
- 导出 `figureCommand()`（抽图参数可单测）；`syncLibrary` 新增 `mergeDocs` 与可注入的 `mirrorItemImpl`。
- 新增 4 个测试：抽图开关、增量落盘与停止、Token 到期估算、settings 视图去敏 + 估算。测试总数 277 全绿。

## 2.2.0 — 在线 MinerU 解析（替代/回退本地 OCR）+ 额度确认气泡（2026-11-08）

### 新增：MinerU 在线解析后端（纯在线，不含离线 MinerU）
- 设置页新增「MinerU 在线解析」组：OCR 后端（auto/ollama/mineru）、Token、API 地址、模型（vlm/pipeline）、语言包、解析范围（只补缺文本页 / 整篇）、单次页数、每日页数上限、轮询/超时/确认等待。
- **Token 只存** `.dsh/runtime/library/settings-ui.json`（或环境变量 `MINERU_API_TOKEN`）；设置视图/快照/日志只给“已配置/指纹/到期时间”，**绝不回显明文**；支持一键清除与“测试 Token”（官方 1 页演示，消耗 1 页额度）。
- 解析流程：本地文本层先跑（`--no-ocr`）→ 只把缺文本页的连续页段交 MinerU → 按 `content_list.json` 的 `page_idx` 合并回页 JSONL。文本页仍本地取，页码/引用不变。
- 单文件 >200MB 或 >单次页数（默认 200，可配到 600）自动用 `py/pdf_tools.py` 拆段；MinerU 结果按 PDF 指纹缓存在 `runtime/mineru-cache/`，重跑不重复扣额度。
- 客户端本地令牌桶（提交 40/分、查询 900/分）、429 `Retry-After` 退避；错误码中文化（A0202/A0211 Token、-60018/-60019 额度、-60005/-60006 体积/页数等）。

### 新增：每日额度与确认气泡
- `.dsh/runtime/library/mineru-usage.json` 按本地自然日记录页数/文件数（保留 31 天历史）；面板新增「MinerU 额度」：今日已用/上限/剩余/重置时间，额度耗尽或等待确认时醒目提示。
- **提交前预检**：今日剩余页数不够本篇时一个请求都不发，直接写 `pendingDecision` 并弹确认气泡：
  - **是** → 本次任务临时改用本地 Ollama 继续（不永久改设置）；
  - **否** → 停止当前任务并暂停自动同步；
  - 气泡出现时自动把「Obsidian 文献库」页切到前台；无应答按设置超时（默认 10 分钟）按“否”处理。
- `Snapshot` 新增 `mineru` 与 `prompt`；新动作 `mineruFallback`、`mineruTest`；进度新增 MinerU 阶段（plan/upload/wait/collect/merge）。
- 等待期用 `progress.state="waiting-user"`，任务槽/索引锁已释放，随时可继续或停止。

### 工程
- 新增 `src/library/mineru-client.ts`（API/上传/轮询/ZIP 解包/错误映射）、`mineru-quota.ts`（额度/JWT 到期/指纹）、`py/pdf_tools.py`（PDF 拆段）。
- 新增 `tests/mineru.test.mjs`（额度日切、错误码、ZIP、假 HTTP 客户端、设置去敏、面板视图、页段规划）。测试总数 270 全绿。

## 2.1.0 — Obsidian 镜像可见性、队列计数与停止任务（2026-11-07）

### 修复：366 篇已向量化，`02Literature/` 却一个文件都没有
- **`refKey` 剥掉 `?server=`**：Zotero 10+ 的 ref 形如 `zotero://user/0/item/KEY?server=ID`，旧实现把查询串当成 key，`storage/<key>` 永远找不到目录 → 每条文献都被判成"没有 PDF 附件"，`state.docs` 始终为空。这是"同步 0 篇、跳过 0、失败 0"的真正原因。
- **同步记账如实报数**：`lastRunResult` 增加 `total / skippedNoPdf / trashed / backfilled / stopped`；"没有 PDF"不再被记成"未变化"。
- **镜像身份统一**：`state.docs` 的键改为主附件 key（与 `docs.jsonl`、`storage/` 目录、既有向量索引同一口径），记录里保留 `itemKey`；条目换主附件时整表写回，不留影子记录。
- **元数据回填**：同步后把 `citekey / notePath / itemKey` 写进既有 `docs.jsonl` 条目，**不重嵌向量**；366 条旧记录的检索引文立刻从 `[[PDF 文件名]]` 升级成 `[[笔记]] · p.N · [@citekey]`。
- **`dry_run` 不再顺手启动真实建索引**。

### 新增：侧栏改名与"还剩多少篇"
- 侧栏标题 `文献库` → **`Obsidian 文献库`**（`Obsidian library`），与 dsh-zotero 的文献面板区分；设置页、面板描述同步改名。
- `Snapshot.queue`：`totalDocs / indexedDocs / notIndexedDocs / pendingOcrDocs / pendingOcrPages / remainingDocs / mirrorDocs / mirrorMissing / etaHours`。
- 进度新增 `queueIndex / queueTotal`：跳过的不占号，"待办第 j/m 篇"与"本轮第 i/n 篇"分开显示。
- 面板新增「处理队列」：全库/已索引/已镜像/待处理/待 OCR 篇页/OCR 预计剩余；`02Literature` 还没笔记时给出醒目提示。
- `lit_status`、`describeProgress` 同步输出队列口径。

### 新增：暂停只停自动同步，停止任务独立
- `pause / resume` 明确为**自动同步**语义：按钮改名「暂停自动同步」/「恢复自动同步」，面板常驻一句说明，不再让人以为会停 OCR。
- 新增 **`停止当前任务`**（面板按钮、`act: stop`、`lit_stop`、`/lit stop`）：写 `<libraryDir>/stop.flag`，`doc_extract.py` 每页之间、`embed.py` 每批之间检查后停下；完成的页缓存保留，续跑命中缓存。进度新增 `state: stopped`。
- `resume`（自动同步）时若 `state.interrupted.action === 'index'`，自动续跑被打断的建索引。
- 停止发生在向量化阶段时整篇下次重做（分块缓存保留）；停在批边界，向量尾部由 `repair()` 修剪。

### 新增：条目级笔记状态 + 补充材料入库
- 镜像**先写笔记**（元数据 + 索引状态），再抽图片/补充材料：每条笔记在同步过程中尽快出现，不再等整库。
- 笔记内新增独立受管块 `<!-- ls:status:begin -->…<!-- ls:status:end -->`：未索引 / 待 OCR x/y / 已索引（页数、OCR 页、向量块、时间、模型、补充材料入库数）。建索引结束后只重写这个块，用户正文一字不动。
- 补充材料纳入向量检索：`py/doc_text.py`（txt/md/csv/html/docx/pptx/xlsx，仅标准库）→ 分块 → 嵌入；docId `<主附件key>-sNN`，记录带 `parentDocId`，检索引文仍指向父笔记并标注「补充材料 NN」。视频与 Zotero 内部缓存（`.zotero-ft-cache` 等）明确跳过。
- **说明**：当前库 372 个主 PDF 目录里没有真正可入库的补充材料（0 个），这条链路先建机制，出现文件即生效。

### 工程
- `scripts/build.mjs` / `scripts/check.mjs` 的语法检查改用临时文件 + 文件重定向 stderr，不再依赖管道（沙箱环境也能构建）。
- 新增 `tests/library-mirror-fixes.test.mjs`：refKey、镜像身份、回填、待办口径、状态块、补充材料目标、progress 状态。测试总数 258 全绿。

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
