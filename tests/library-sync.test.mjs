import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MANAGED_BEGIN,
  MANAGED_END,
  authorsOf,
  figureCommand,
  figurePageCaption,
  figurePageCandidates,
  managedSection,
  mergeManaged,
  mirrorItem,
  moveToTrash,
  pagesToSpec,
  parseCitekey,
  recordFiles,
  renderNote,
  renderPagesMarkdown,
  syncLibrary,
  zoneForItemType,
} from '../dist/library/sync.js'

function tempDir(tag) {
  return mkdtempSync(join(tmpdir(), 'litsync-' + tag + '-'))
}

test('citekey 从 Better BibTeX 写进 extra 的 Citation Key 里取', () => {
  assert.equal(parseCitekey('Citation Key: wu2025seeing'), 'wu2025seeing')
  assert.equal(parseCitekey('citation key：wu2025\n其他内容'), 'wu2025')
  assert.equal(parseCitekey('Citation Key: foo,bar'), 'foo')
  assert.equal(parseCitekey(''), '')
  assert.equal(parseCitekey(undefined), '')
  assert.equal(parseCitekey('无 citekey 的条目'), '')
})

test('图书类进 01Knowledge，其余进 02Literature', () => {
  for (const type of ['book', 'bookSection', 'thesis', 'manuscript']) assert.equal(zoneForItemType(type), 'knowledge')
  for (const type of ['journalArticle', 'conferencePaper', 'preprint', '', undefined]) assert.equal(zoneForItemType(type), 'literature')
})

test('作者名优先姓, 名，退化到单 name 字段', () => {
  assert.deepEqual(
    authorsOf([{ lastName: 'Wu', firstName: 'Yuwei' }, { name: '某机构' }, { firstName: '无姓' }]),
    ['Wu, Yuwei', '某机构'],
  )
  assert.deepEqual(authorsOf(null), [])
})

test('受管区块按章节生成，空内容不产生空标题', () => {
  const section = managedSection({
    title: 'T',
    authors: ['Wu, Yuwei'],
    year: 2025,
    venue: 'SA XR',
    doi: '10.1145/x',
    citekey: 'wu2025',
    zoteroRef: 'zotero://user/0/item/KEY',
    itemType: 'conferencePaper',
    tags: ['XR'],
    abstract: '摘要正文',
    figures: [{ rel: '02Literature/figures/A/p001-fig01.png', page: 1, index: 1, kind: 'figure', caption: '图注' }],
    supplementary: [{ rel: '02Literature/Supplementary/Supplementary - 01 - A - 2025 - data.xlsx' }],
  })
  assert.match(section, /## 元数据/)
  assert.match(section, /- 引用：\[@wu2025\]/)
  assert.match(section, /- DOI：\[10\.1145\/x\]\(https:\/\/doi\.org\/10\.1145\/x\)/)
  assert.match(section, /## 摘要/)
  assert.match(section, /!\[\[02Literature\/figures\/A\/p001-fig01\.png\]\] 第 1 页 图 1：图注/)
  assert.match(section, /## 补充材料/)

  const thin = managedSection({ title: '只有标题', authors: [], itemType: 'journalArticle' })
  assert.match(thin, /## 元数据/)
  assert.doesNotMatch(thin, /## 摘要/)
  assert.doesNotMatch(thin, /## 图片/)
  assert.doesNotMatch(thin, /## 补充材料/)
})

test('mergeManaged 只替换区块内部，用户写在区块外的内容一字不动', () => {
  const existing = '# 笔记\n\n<!-- ls:begin -->\n旧内容\n<!-- ls:end -->\n\n## 我的想法\n\n这句话不能被改。\n'
  const merged = mergeManaged(existing, '## 元数据\n\n- 新')
  assert.equal(merged.changed, true)
  assert.match(merged.content, /## 元数据/)
  assert.doesNotMatch(merged.content, /旧内容/)
  assert.match(merged.content, /这句话不能被改。/)
  assert.equal(merged.content.indexOf(MANAGED_BEGIN) < merged.content.indexOf(MANAGED_END), true)

  // 内容没变时 changed 为假，避免每次同步都重写文件。
  const again = mergeManaged(merged.content, '## 元数据\n\n- 新')
  assert.equal(again.changed, false)

  // 没有区块的文件：追加到末尾，原内容保留。
  const appended = mergeManaged('# 手写笔记\n\n正文\n', '## 元数据\n\n- X')
  assert.match(appended.content, /# 手写笔记/)
  assert.match(appended.content, /## 元数据/)
  assert.ok(appended.content.indexOf(MANAGED_BEGIN) > appended.content.indexOf('正文'))
})

test('renderNote 产出 frontmatter + 受管区块 + 给用户留的笔记段', () => {
  const note = renderNote({ title: '题目', authors: ['Wu, Yuwei'], year: 2025, citekey: 'wu2025', itemType: 'journalArticle', tags: ['a'] }, 'Wu 等 - 2025 - 题目')
  assert.match(note, /^---\n/)
  assert.match(note, /title: "题目"/)
  assert.match(note, /citekey: "wu2025"/)
  assert.match(note, /^# Wu 等 - 2025 - 题目/m)
  assert.match(note, /## 笔记/)
  assert.ok(note.indexOf(MANAGED_BEGIN) < note.indexOf(MANAGED_END))
})

test('补充材料页面渲染成带页码章节的 Markdown', () => {
  const md = renderPagesMarkdown('补充材料标题', [
    { page: 1, text: '第一页正文' },
    { page: 2, text: '   ' },
    { page: 3, text: '第三页正文' },
  ])
  assert.match(md, /^# 补充材料标题/m)
  assert.match(md, /## 第 1 页\n\n第一页正文/)
  assert.match(md, /## 第 3 页\n\n第三页正文/)
  assert.doesNotMatch(md, /第 2 页/)
})

test('moveToTrash 移到 .trash/<时间戳>/ 并保留相对路径', () => {
  const vault = tempDir('trash')
  try {
    const rel = '02Literature/notes/a.md'
    mkdirSync(join(vault, '02Literature', 'notes'), { recursive: true })
    writeFileSync(join(vault, rel), 'x')
    assert.equal(moveToTrash(vault, rel, '2025-01-02-03-04-05'), rel)
    assert.equal(existsSync(join(vault, rel)), false)
    const trashed = join(vault, '.trash', '2025-01-02-03-04-05', rel)
    assert.equal(existsSync(trashed), true)
    assert.equal(readFileSync(trashed, 'utf8'), 'x')
    // 源文件不存在时返回 null，不抛异常。
    assert.equal(moveToTrash(vault, '并不存在的文件.md'), null)
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})

test('recordFiles 汇总一条记录名下所有受管文件', () => {
  const files = recordFiles({
    notePath: '02Literature/a.md',
    figures: [{ rel: '02Literature/figures/a/p001-fig01.png' }, {}],
    supplementary: [{ rel: '02Literature/Supplementary/Supplementary - 01 - x.xlsx' }],
  })
  assert.deepEqual(files, [
    '02Literature/a.md',
    '02Literature/figures/a/p001-fig01.png',
    '02Literature/Supplementary/Supplementary - 01 - x.xlsx',
  ])
  assert.deepEqual(recordFiles(null), [])
})

test('抽图命令：默认不加 --fallback-page / --captions，开启才加', () => {
  assert.deepEqual(
    figureCommand({ ocrDpi: 150 }, 'a.pdf', 'out'),
    ['--pdf', 'a.pdf', '--out-dir', 'out', '--dpi', '150'],
  )
  const withFallback = figureCommand({ ocrDpi: 200, figurePageFallback: true }, 'a.pdf', 'out')
  assert.ok(withFallback.includes('--fallback-page'))
  assert.ok(!withFallback.includes('--captions'))
  assert.equal(withFallback[withFallback.indexOf('--dpi') + 1], '200')
  const withCaptions = figureCommand({ ocrDpi: 150, figureCaptions: true }, 'a.pdf', 'out')
  assert.ok(withCaptions.includes('--captions'))
  const withLayout = figureCommand({ ocrDpi: 150, layoutModelPath: 'D:/m.pt' }, 'a.pdf', 'out')
  assert.deepEqual(withLayout.slice(-2), ['--layout-model', 'D:/m.pt'])
  // 未配置时不能出现空字符串参数（figures.py 会把它当路径）。
  assert.equal(withLayout.includes(''), false)
})

test('图版页：只挑 OCR 无正文的页，页面区间压缩给 figures.py', () => {
  assert.equal(pagesToSpec([359, 377, 380, 381, 382]), '359,377,380-382')
  assert.equal(pagesToSpec([]), '')
  assert.equal(pagesToSpec([5, 3, 5, 0, -1]), '3,5')
  // 扫描书的图版页常带页眉/图例的二三十个字，阈值放宽到 200 字才不会漏。
  const body = '正文'.repeat(120)
  const rows = [
    { page: 1, text: body, source: 'text' },
    { page: 359, text: '第 5 章 雷达噪声与干扰环境 · 343 書', source: 'mineru' },
    { page: 360, text: '', source: 'blank' },
    { page: 361, text: '短', source: 'ocr' },
  ]
  assert.deepEqual(figurePageCandidates(rows), [359, 361])
  const cmd = figureCommand({ ocrDpi: 150 }, 'a.pdf', 'out', {
    pages: [359, 361, 362],
    figurePages: true,
  })
  assert.equal(cmd[cmd.indexOf('--pages') + 1], '359,361-362')
  assert.ok(cmd.includes('--figure-pages'))
  // 普通抽图不能带这两个参数：否则会把整本 PDF 当成图版页整页裁图。
  assert.ok(!figureCommand({ ocrDpi: 150 }, 'a.pdf', 'out').includes('--figure-pages'))
  // 图版页的图注从页缓存取，取不到就留空（绝不编造）。
  const pages = [
    { page: 360, text: '○ 344 ○ 雷达环境与电波传播特性\n\n图 5.13 大气无线电噪声世界分布图(春节,00~04LT)' },
    { page: 361, text: '普通正文，没有图注' },
  ]
  assert.equal(figurePageCaption(pages, 360), '图 5.13 大气无线电噪声世界分布图(春节,00~04LT)')
  assert.equal(figurePageCaption(pages, 361), '')
  assert.equal(figurePageCaption(pages, 999), '')
})

/** 假 Zotero reader：一次返回全部条目，itemDetail 原样回 ref。 */
function fakeReader(keys) {
  return {
    async listItems() {
      return {
        total: keys.length,
        items: keys.map(key => ({ ref: 'zotero://user/0/item/' + key })),
        nextOffset: null,
      }
    },
    async itemDetail(row) {
      return { ref: row.ref, itemType: 'journalArticle', title: 'T ' + row.ref }
    },
  }
}

function fakeMirror(record, call) {
  return async input => {
    if (typeof call === 'function') call(input)
    return {
      docId: record.docId,
      itemKey: record.itemKey,
      notePath: '02Literature/' + record.docId + '.md',
      noteWritten: true,
      ...record,
    }
  }
}

test('syncLibrary 每篇镜像完就增量并进 state.docs（停止也保留进度）', async () => {
  const merged = []
  let replaced = null
  const summary = await syncLibrary({
    reader: fakeReader(['A1A1A1A1', 'A2A2A2A2', 'A3A3A3A3']),
    settings: {},
    vault: tempDir('merge'),
    state: { docs: {} },
    libraryDir: tempDir('merge-lib'),
    dryRun: false,
    mergeDocs: docs => merged.push(docs),
    replaceDocs: docs => { replaced = docs },
    mirrorItemImpl: fakeMirror({ noteWritten: true }),
  })
  assert.equal(summary.mirrored, 3)
  assert.deepEqual(merged.map(item => Object.keys(item)[0]), ['A1A1A1A1', 'A2A2A2A2', 'A3A3A3A3'])
  // 整轮跑完才整表替换（负责清理换主附件的旧键）
  assert.deepEqual(Object.keys(replaced).sort(), ['A1A1A1A1', 'A2A2A2A2', 'A3A3A3A3'])
})

test('syncLibrary 被停止时：已扫到的篇目并入 docs，不做整表替换', async () => {
  const merged = []
  let replaced = null
  const summary = await syncLibrary({
    reader: fakeReader(['B1B1B1B1', 'B2B2B2B2', 'B3B3B3B3']),
    settings: {},
    vault: tempDir('stop'),
    state: { docs: { OLD: { notePath: '02Literature/OLD.md' } } },
    libraryDir: tempDir('stop-lib'),
    shouldStop: () => merged.length >= 1,
    mergeDocs: docs => merged.push(docs),
    replaceDocs: docs => { replaced = docs },
    mirrorItemImpl: fakeMirror({ noteWritten: true }),
  })
  assert.equal(summary.stopped, true)
  assert.equal(replaced, null)
  assert.equal(merged.length, 1)
  assert.deepEqual(Object.keys(merged[0]), ['B1B1B1B1'])
})


test('镜像落位按 Zotero 集合：Knowledge→01Knowledge，其它→02Literature/<集合路径>', async () => {
  const vault = tempDir('collections')
  const zotero = join(vault, 'Zotero')
  const storageKey = 'AAAA1111'
  mkdirSync(join(zotero, 'storage', storageKey), { recursive: true })
  writeFileSync(join(zotero, 'storage', storageKey, 'X - 2020 - Y.pdf'), 'x')
  const settings = { zoteroDataDir: zotero, ocrDpi: 150, embedModel: 'bge-m3:latest' }
  const collectionPaths = new Map([
    ['COLL1234', ['808', 'Clutter']],
    ['KNOW1234', ['Knowledge']],
  ])
  const baseDetail = {
    ref: 'zotero://user/0/item/ITEM1111',
    itemType: 'journalArticle',
    title: 'X',
    creators: [],
    tags: [],
    bestAttachment: { ref: 'zotero://user/0/attachment/' + storageKey },
    attachments: { items: [] },
  }
  try {
    const under808 = await mirrorItem({
      detail: { ...baseDetail, collections: [{ ref: 'zotero://user/0/collection/COLL1234', name: 'Clutter' }] },
      settings, vault, pythonExe: 'python', dryRun: true, collectionPaths,
    })
    assert.match(under808.notePath, /^02Literature\/808\/Clutter\//)
    assert.deepEqual(under808.collections, ['808/Clutter'])

    const underKnowledge = await mirrorItem({
      detail: { ...baseDetail, itemType: 'book', collections: [{ ref: 'zotero://user/0/collection/KNOW1234', name: 'Knowledge' }] },
      settings, vault, pythonExe: 'python', dryRun: true, collectionPaths,
    })
    // Knowledge 区不套 Knowledge 子目录
    assert.match(underKnowledge.notePath, /^01Knowledge\//)
    assert.deepEqual(underKnowledge.collections, ['Knowledge'])
  } finally {
    rmSync(vault, { recursive: true, force: true })
  }
})
