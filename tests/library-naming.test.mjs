import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseAttangerName, pickMainAttachment, planItemLayout, supplementaryName,
  figureName, notePath, figurePath, supplementaryPath, sanitizeSegment, fitPath,
  isVideo, isTextDoc, isPdf, stemName, extName,
} from '../dist/library/naming.js'

test('Attanger 文件名解析：真实样本', () => {
  assert.deepEqual(parseAttangerName('钱 - 1980 - 工程控制论(上).pdf'), { author: '钱', year: '1980', title: '工程控制论(上)', stem: '钱 - 1980 - 工程控制论(上)' })
  assert.deepEqual(parseAttangerName('Skolnik - 2010 - 雷达手册.pdf'), { author: 'Skolnik', year: '2010', title: '雷达手册', stem: 'Skolnik - 2010 - 雷达手册' })
  assert.deepEqual(parseAttangerName('贲 等 - 2006 - 机载雷达技术.pdf'), { author: '贲 等', year: '2006', title: '机载雷达技术', stem: '贲 等 - 2006 - 机载雷达技术' })
})

test('Attanger 文件名解析：不匹配返回 null', () => {
  assert.equal(parseAttangerName('scan001.pdf'), null)
  assert.equal(parseAttangerName('作者-2001-标题.pdf'), null)
  assert.equal(parseAttangerName('作者 - 01 - 标题.pdf'), null)
  assert.equal(parseAttangerName(' - 2001 - 标题.pdf'), null)
})

test('主 PDF 选择：优先 Attanger 命名，页数多者优先', () => {
  const list = [
    { fileName: '补充材料.pdf', pages: 3 },
    { fileName: '钱 - 1980 - 工程控制论(上).pdf', pages: 500 },
    { fileName: '钱 - 1980 - 工程控制论(下).pdf', pages: 480 },
  ]
  const picked = pickMainAttachment(list)
  assert.equal(picked.main.fileName, '钱 - 1980 - 工程控制论(上).pdf')
  assert.equal(picked.needsAttanger, false)
})

test('主 PDF 选择：全部未命名时回退第一份 PDF 并标注 needsAttanger', () => {
  const picked = pickMainAttachment([{ fileName: 'b.pdf' }, { fileName: 'a.pdf' }])
  assert.equal(picked.main.fileName, 'b.pdf')
  assert.equal(picked.needsAttanger, true)
})

test('条目落位：主 PDF + 2 补充 PDF + 1 xlsx + 1 mp4', () => {
  const plan = planItemLayout({
    attachments: [
      { fileName: '钱 - 1980 - 工程控制论(上).pdf', pages: 600 },
      { fileName: '附录A.pdf', pages: 12 },
      { fileName: '习题解答.pdf', pages: 30 },
      { fileName: '数据表.xlsx' },
      { fileName: '讲解录像.mp4' },
    ],
  })
  assert.equal(plan.main.fileName, '钱 - 1980 - 工程控制论(上).pdf')
  assert.equal(plan.mainStem, '钱 - 1980 - 工程控制论(上)')
  assert.deepEqual(plan.videos, ['讲解录像.mp4'])
  assert.equal(plan.supplementary.length, 3)
  assert.deepEqual(plan.supplementary.map((s) => s.num), [1, 2, 3])
  assert.deepEqual(plan.supplementary.map((s) => s.kind), ['parse', 'parse', 'copy'])
  // 命名用条目级字段（与 Attanger 主 PDF 同源），仅 NN 递增区分
  assert.equal(plan.supplementary[0].name, 'Supplementary - 01 - 钱 - 1980 - 工程控制论(上).md')
  assert.equal(plan.supplementary[1].name, 'Supplementary - 02 - 钱 - 1980 - 工程控制论(上).md')
  assert.equal(plan.supplementary[2].name, 'Supplementary - 03 - 钱 - 1980 - 工程控制论(上).xlsx')
})

test('补充件命名：缺项自动省略分隔符', () => {
  assert.equal(supplementaryName({ author: '', year: '', title: 't', num: 1, ext: '.md' }), 'Supplementary - 01 - t.md')
  assert.equal(supplementaryName({ author: 'A', year: '2001', title: 'T', num: 12, ext: '.pdf' }), 'Supplementary - 12 - A - 2001 - T.pdf')
})

test('图片命名与路径：无下划线辅助目录', () => {
  assert.equal(figureName(12, 1), 'p012-fig01.png')
  assert.equal(figureName(7, 12), 'p007-fig12.png')
  assert.equal(figureName(7, 1, 'table'), 'p007-tab01.png')
  assert.equal(figureName(7, 2, 'formula'), 'p007-eq02.png')
  assert.equal(figurePath({ zone: 'knowledge', noteStem: '钱 - 1980 - 工程控制论(上)', file: 'p012-fig01.png' }),
    '01Knowledge/figures/钱 - 1980 - 工程控制论(上)/p012-fig01.png')
  assert.equal(figurePath({ zone: 'literature', noteStem: 'A - 2001 - T', file: 'p003-fig02.png' }),
    '02Literature/figures/A - 2001 - T/p003-fig02.png')
})

test('笔记与补充件路径', () => {
  assert.equal(notePath({ zone: 'knowledge', collectionPath: 'Knowledge', noteStem: '钱 - 1980 - 工程控制论(上)' }),
    '01Knowledge/Knowledge/钱 - 1980 - 工程控制论(上).md')
  assert.equal(notePath({ zone: 'literature', collectionPath: '808/Radar', noteStem: 'X - 2020 - Y' }),
    '02Literature/808/Radar/X - 2020 - Y.md')
  assert.equal(supplementaryPath('Supplementary - 01 - 钱 - 1980 - 附录A.md'),
    '02Literature/Supplementary/Supplementary - 01 - 钱 - 1980 - 附录A.md')
})

test('段名净化：非法字符、保留名、空白', () => {
  assert.equal(sanitizeSegment('a/b:c*d?'), 'a_b_c_d_')
  assert.equal(sanitizeSegment('  CON  '), '_CON')
  assert.equal(sanitizeSegment('   '), '未命名')
  assert.equal(sanitizeSegment('.hidden'), 'hidden')
})

test('扩展名分类', () => {
  assert.equal(isVideo('a.MP4'), true)
  assert.equal(isVideo('a.pdf'), false)
  assert.equal(isTextDoc('b.xlsx'), true)
  assert.equal(isPdf('c.PDF'), true)
  assert.equal(stemName('a - b.pdf'), 'a - b')
  assert.equal(extName('noext'), '')
})

test('长路径收尾不越界', () => {
  const long = '01Knowledge/' + 'x'.repeat(150) + '/' + 'y'.repeat(120) + '.md'
  const fitted = fitPath('E:/Obsidian-Database', long)
  assert.ok(('E:/Obsidian-Database/' + fitted).length <= 240)
  assert.ok(fitted.endsWith('.md'))
})
