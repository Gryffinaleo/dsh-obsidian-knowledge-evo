<div align="center">

# dsh-obsidian-knowledge-evo

**DeepSeek Harness 插件：把 Zotero 文献库和项目日志，编译成一座会自我进化的 Obsidian 知识库。本地向量检索、本地 OCR、本地嵌入，零云端依赖。**

[![License](https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square)](LICENSE)
[![Version](https://img.shields.io/badge/version-2.3.0-0e7490.svg?style=flat-square)](CHANGELOG.md)
[![Platform](https://img.shields.io/badge/platform-DeepSeek%20Harness%20Desktop-4c1d95.svg?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Tests](https://img.shields.io/badge/tests-305%20passing-16a34a.svg?style=flat-square)](tests)

</div>

---

## 这是什么

两件事，一个插件：

- **govern** — 把 `00Projects/` 的项目日志编译成 `01Knowledge/` 里的**当前最佳知识**，不是流水账。候选抽取 → 检索比对 → 关系判定 → Change Plan → 独立二次校验 → 只有 `pass` 才落盘，全程可回滚。
- **library** — 把 Zotero 文献库镜像进 `02Literature/`，在 `04Embedded-vector/` 建本地向量索引，让你直接问"我库里哪篇讲过这个"，答案带页码和 citekey。

> `00Projects` 是证据，`01Knowledge` + `02Literature` 是综合，`.dsh/runtime/` 是事务日志。

## 核心特性

- **本地全链路** — PyMuPDF 取文本 → DocLayout-YOLO 定位图/表/公式 → 本地 Ollama 视觉模型 OCR → bge-m3 嵌入。不调用任何云端解析服务，断网可用。
- **MinerU 在线加速（可选）** — 填 MinerU Token 即可把缺文本页交给云端精准解析（vlm/pipeline），**纯在线调用，不含任何离线 MinerU**；每日 2000 页额度本地记账，额度不足先弹气泡问"是否改用本地 Ollama 继续"，选否就停任务并暂停同步。文件会上传 MinerU，涉密材料请继续用本地 Ollama。
- **页码级引用** — 分块**永不跨页**，检索结果直接给 `[[笔记]] · p.12 · [@citekey]`，不会把你引到"大概某处"。
- **一次同步，bib 也齐** — 镜像同步时顺带把 Zotero 全库导出成 `03Reference/library.bib`（BibTeX，citekey 与笔记一致）；`[@citekey]` 直接可引，不用再手动从 Zotero 导出。只写 `library.bib`，其它 `*.bib` 不碰。
- **引用气泡 + 侧边栏** — `lit_search` 命中在聊天里显示为文献卡片（citekey / 笔记 / 页码 / 摘录），点开在右侧栏「文献引用」标签里看引用全文与笔记路径；与 `/obsidian` 问答协议配合，证据随手可查。
- **增量且可续跑** — PDF 按 `size+mtime` 短路、OCR 按页缓存、向量按块 id 原地覆盖。中断十次也不必从头再来。
- **进度看得见** — 面板（「Obsidian 文献库」）与 `/obsidian status` 会显示"全库多少篇、已索引多少、还剩多少待处理"、"正在扫哪一篇、第几页、本篇 OCR 几/几"；逐页日志写在 `.dsh/runtime/library/logs/ocr-*.log`；卡住有停滞看门狗。
- **镜像逐条可见** — 同步成功一条就写一条笔记（元数据 + `<!-- ls:status -->` 索引状态块），不必等整库向量化完成；建索引结束后只更新状态块，用户正文不动。
- **事件驱动，无定时器** — 监听 Zotero 的 `zotero.sqlite-wal` 与 `storage/`，5 秒防抖；「暂停自动同步」只停这条自动链路，「停止当前任务」才会中断正在跑的 OCR/向量化（逐页/逐批停在边界，缓存保留可续跑）。
- **补充材料也入库** — 条目里的 txt/md/csv/html/docx/pptx/xlsx 补充材料会单独分块嵌入，检索时标注「补充材料 NN」并仍指向父笔记；视频与 Zotero 内部缓存跳过。
- **不覆盖你的笔记** — 镜像笔记里只有 `<!-- ls:begin -->…<!-- ls:end -->` 与 `<!-- ls:status:begin -->…<!-- ls:status:end -->` 两个受管区块由插件重写，其余内容一字不动；删除一律进 `.trash/`。
- **模型随便换** — OCR 模型、嵌入模型、Ollama 地址、python 解释器都是配置项；换嵌入模型自动新开索引目录，旧索引保留可回退。
- **地址自动发现** — 从 `prefs.js` 读 Zotero 数据目录，从 `obsidian.json` 读当前打开的库，不用手填。

## 安装

插件以**本地目录**形式装进 DSH 的 desktop profile：

```
E:\Obsidian-Database\.dsh\plugins\dsh-obsidian-knowledge-evo
```

在插件管理器里用「本地目录安装」指向该目录，或让模型执行：

```
plugin_manager  action: install_bundle  target: <上面这个绝对路径>
```

装完重启 `dsh web`：侧栏出现「Obsidian 文献库」页，设置页出现 15 个配置项，同时注册 9 个 `lit_*` 工具和 `/obsidian` 命令。

**前置条件**

| 依赖 | 用途 | 缺失时 |
|---|---|---|
| `dsh-zotero` 插件的 **library 组件** | 读条目元数据做镜像 | 索引与检索照常，`lit_sync` 提示去启用 |
| Ollama + vision 模型（如 `deepseek-ocr`） | 无文本层页与公式识别 | `lit_doctor` 明确报错 |
| Ollama + embedding 模型（如 `bge-m3`） | 向量化 | 同上 |
| MinerU Token（可选，[mineru.net](https://mineru.net)） | 在线精准解析缺文本页（替代 CPU OCR） | 不填则继续用本地 Ollama；填在插件「Obsidian 文献库参数 → MinerU 在线解析」 |
| 带 `pymupdf`、`numpy` 的 python | 解析与切图 | 插件自动探测 conda 环境与 PATH |

## 用法

```
/obsidian status              自动同步状态、队列口径、索引规模、待 OCR 页数
/obsidian sync                按 Zotero 现状刷新镜像并补索引
/obsidian index               增量建索引
/obsidian search XR 眼动      本地检索
/obsidian models              列出本机可选的 OCR / 嵌入模型
/obsidian doctor              自检 python、Ollama、索引、目录
/obsidian pause · /obsidian resume 暂停 / 恢复自动同步（不中断正在跑的 OCR）
/obsidian stop                停止当前任务（逐页/逐批停在边界，可续跑）
```

也可以直接让模型调用：`lit_search`、`lit_index`、`lit_sync`、`lit_pause`、`lit_resume`、`lit_models`、`lit_doctor`、`lit_status`。

## MinerU 在线 OCR（可选）

1. 到 [mineru.net](https://mineru.net) 申请 API Token。
2. 打开「Obsidian 文献库」参数页 → **MinerU 在线解析**：粘贴 Token、保存；可点「测试 Token」（会提交官方 1 页演示 PDF，消耗 1 页额度）。
3. `OCR 后端` 选 `auto`（有 Token 用 MinerU，否则 Ollama）或 `mineru`。
4. 面板会显示今日已用/上限/剩余页数；额度不足时**不会先提交**，而是弹确认气泡：
   - **是，用本地 Ollama 继续** → 本次任务临时切回 Ollama；
   - **否，停止任务并暂停同步** → 停任务 + 暂停自动同步。
5. 只把缺文本页交给 MinerU（默认），也可在设置里改成整篇解析；文件会上传 MinerU 云端，涉密材料请保持本地 Ollama。

## 解析与索引

| 阶段 | 脚本 | 产出 |
|---|---|---|
| 取证 | `py/doc_extract.py` / MinerU | 逐页文本；无文本层页走 OCR 或在线 MinerU，页级缓存 |
| 拆段 | `py/pdf_tools.py` | MinerU 单次 >200 页/>200MB 时按页段拆临时 PDF |
| 分块 | `py/chunk.py` | 页内块；删页眉页脚、拼回断行、识别章节标题 |
| 嵌入 | `py/embed.py` | `vectors.f32`（float32，L2 归一化，可原地覆盖） |
| 检索 | `py/search.py` | 余弦 + 字面命中加成，输出引文行 |

OCR 队列按"待补页数"升序处理（小文献先完成，大书排后面）。单页失败写入 `*.fail.json` 并计入 `needsOcr`，下一轮重试；同一页连续 3 次失败才放弃，并在面板与 `/obsidian status` 里单独计数。提取器语义有版本号，旧版页面缓存会被自动重建，不会把"已经 OCR 完的书"永远当成待办。

```
04Embedded-vector/
    docs.jsonl                 条目清单（PDF / 笔记 / citekey / 指纹）
    bge-m3-latest-1024/
        meta.json              模型、维度、块数、时间戳
        chunks.jsonl           每块一行，行序 == 向量行序
        vectors.f32            原始 float32
```

无界面重建（首次建库、或换模型后）：

```bash
node scripts/build-index.mjs                          # 只走文件系统发现 storage/<附件键>/
node scripts/build-index.mjs --ocr-pending --force     # 只补缺文本层的那批文献
```

## 命名与落位

- **主 PDF** — 附件文件名被 Attanger 按 `{firstCreator} - {year} - {title(≤100)}` 重命名者；判定用**文件名**，不用 Zotero 的 title 字段。
- **主笔记** — 主 PDF 文件名去扩展名，落 `01Knowledge/`（图书）或 `02Literature/`（论文）。
- **补充材料** — `Supplementary - NN - 作者 - 年份 - 标题`，统一落 `02Literature/Supplementary/`。
- **图片** — `figures/<笔记名>/p<页3位>-fig<序2位>.png`，表格 `-tab`、公式 `-eq`；不使用 `_assets` 一类下划线目录。
- **视频** — 一律跳过（不复制、不解析、不登记）。

## 配置项

`ocrModel` · `embedModel` · `ollamaBaseUrl` · `pythonExe` · `layoutModelPath` · `zoteroDataDir` · `vaultPath` · `ocrDpi` · `ocrEnabled` · `ocrTimeoutMs` · `chunkChars` · `embedBatch` · `debounceMs` · `autoSyncOnStart` · `ocrProvider` · `mineruApiToken` · `mineruBaseUrl` · `mineruModel` · `mineruLanguage` · `mineruScope` · `mineruMaxPagesPerRequest` · `mineruDailyPageLimit` · `mineruPollIntervalMs` · `mineruRequestTimeoutMs` · `mineruDecisionTimeoutMs`

留空即自动发现。`/obsidian models` 会列出本机可填的模型名。

## 数据边界

- `00Projects/`、`03Reference/`、`04Embedded-vector/` 在自动流程里**永不可写**。
- 写入目标只有 `01Knowledge/` 与 `02Literature/`，且必须经过快照 → 写入 → 校验 → 记录。
- 自动流程只读 `02Literature/Supplementary/` 与 `figures/`。
- 状态、缓存、日志、草稿全在 `.dsh/runtime/` 下，不进四个内容区。
- 选择 MinerU 后端时，PDF 缺文本页段会上传到 MinerU 云端；Token 只存运行期 `settings-ui.json`（或环境变量），不会写进日志/快照/笔记。
- 冲突、替换、删除、跨页合并一律进人工治理队列，不自动裁决。

## 开发验证

```bash
# 没有 node 在 PATH 时，用 Electron 当 node
ELECTRON_RUN_AS_NODE=1 "D:/DeepSeekHarness/DeepSeek Harness.exe" scripts/build.mjs
ELECTRON_RUN_AS_NODE=1 "D:/DeepSeekHarness/DeepSeek Harness.exe" scripts/check.mjs
ELECTRON_RUN_AS_NODE=1 "D:/DeepSeekHarness/DeepSeek Harness.exe" --test tests/*.test.mjs
```

`build` 检查语法并从 `src` 生成 `dist`；`check` 校验源码与产物逐字一致、BUILD 版本一致、已安装 SKILL 版本一致；测试在临时目录建独立知识库，不碰真实 Vault。

## 相关

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — 宿主运行时
- [dsh-zotero](https://github.com/Hongcheng-LI/dsh-zotero) — 文献库读写与 library 组件
- [DocLayout-YOLO](https://github.com/opendatalab/DocLayout-YOLO) — 版面检测权重
- [BAAI/bge-m3](https://huggingface.co/BAAI/bge-m3) — 默认嵌入模型

## 许可

[MIT](LICENSE) © 2026 chokolato
