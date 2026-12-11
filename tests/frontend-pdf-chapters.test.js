'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8')

function harness() {
  const context = vm.createContext({
    document: { addEventListener() {} }, window: {}, console,
    setTimeout, clearTimeout, fetch: () => assert.fail('chapter recognition must stay offline')
  })
  vm.runInContext(source, context)
  return context
}

function textContent(lines) {
  return { items: lines.flatMap((line, index) => String(line).split(/(\s+)/).filter(Boolean).map((str, part) => ({
    str, transform: [12, 0, 0, 12, 30 + part * 80, 780 - index * 24]
  }))) }
}

function pdf(pages, pageCount = 60, labels = null) {
  return {
    numPages: pageCount,
    getPageLabels: async () => labels,
    getPage: async (number) => {
      if (pages[number] instanceof Error) throw pages[number]
      return { getTextContent: async () => textContent(pages[number] || ['正文练习']) }
    }
  }
}

const screenshotContents = [
  '目录', '第一章 基础计算................2',
  '1.1 一元二次方程...............2', '1.2 一元二次不等式............10',
  '1.3 分式不等式...............17', '1.4 绝对值不等式............22',
  '1.5 指数运算................27', '第二章 初中函数衔接.........33',
  '2.1 一次函数................33', '2.2 二次函数................41',
  '2.3 反比例函数..............50'
]
const body = {
  2: ['第一章 基础计算', '1.1 一元二次方程'],
  10: ['1.2 一元二次不等式'], 17: ['1.3 分式不等式'],
  22: ['1.4 绝对值不等式'], 27: ['1.5 指数运算'],
  33: ['第二章 初中函数衔接', '2.1 一次函数'],
  41: ['2.2 二次函数'], 50: ['2.3 反比例函数']
}
const plain = (value) => JSON.parse(JSON.stringify(value))
const ranges = (list) => plain(list).map(({ title, startPage, endPage }) => [title, startPage, endPage])

test('the reported chapter + decimal-section directory yields whole chapters and exact subsection ranges', async () => {
  const h = harness()
  const result = await h.detectPdfLectures(pdf({ 1: screenshotContents, ...body }))
  assert.deepEqual(ranges(result), [
    ['第一章 基础计算', 2, 32], ['1.1 一元二次方程', 2, 9],
    ['1.2 一元二次不等式', 10, 16], ['1.3 分式不等式', 17, 21],
    ['1.4 绝对值不等式', 22, 26], ['1.5 指数运算', 27, 32],
    ['第二章 初中函数衔接', 33, 60], ['2.1 一次函数', 33, 40],
    ['2.2 二次函数', 41, 49], ['2.3 反比例函数', 50, 60]
  ])
  assert.ok(result.every((entry) => entry.startPage > 1), 'the contents page is not course content')
  const selected = result.find((entry) => entry.key === 'section-1.2')
  assert.deepEqual(plain(h.buildPageRange(selected.startPage, selected.endPage)), [10, 11, 12, 13, 14, 15, 16])
})

test('stale printed page numbers never override actual body titles or create out-of-range selections', async () => {
  const h = harness()
  const stale = screenshotContents.map((line) => line.replace(/10$/, '14').replace(/17$/, '24')
    .replace(/22$/, '31').replace(/27$/, '38').replace(/33$/, '48').replace(/41$/, '58').replace(/50$/, '72'))
  const actualBody = {
    2: body[2], 12: body[10], 21: body[17], 27: body[22],
    34: body[27], 42: body[33], 51: body[41], 62: body[50]
  }
  const result = await h.detectPdfLectures(pdf({ 1: stale, ...actualBody }, 70))
  assert.equal(result.length, 10)
  assert.deepEqual(ranges(result).filter(([title]) => /^1\.[123]/.test(title)), [
    ['1.1 一元二次方程', 2, 11], ['1.2 一元二次不等式', 12, 20], ['1.3 分式不等式', 21, 26]
  ])
  assert.equal(result.find((entry) => entry.key === 'section-2.3').startPage, 62)
  assert.ok(result.every((entry) => entry.endPage <= 70))
})

test('a missing heading can use a consistent physical-page offset verified by multiple body anchors', async () => {
  const h = harness()
  const shifted = Object.fromEntries(Object.entries(body).filter(([number]) => Number(number) !== 10)
    .map(([number, lines]) => [Number(number) + 2, lines]))
  const result = await h.detectPdfLectures(pdf({ 1: ['封面'], 2: screenshotContents, ...shifted }, 62))
  assert.equal(result.length, 10)
  assert.deepEqual(ranges(result).find(([title]) => title.startsWith('1.2')), ['1.2 一元二次不等式', 12, 18])
  assert.deepEqual(ranges(result)[0], ['第一章 基础计算', 4, 34])
})

test('conflicting offsets leave an unresolved boundary unavailable instead of merging the next chapter into feedback', async () => {
  const h = harness()
  const contents = ['目录', '1.1 方程........2', '1.2 不等式........10', '1.3 函数........17']
  const result = await h.detectPdfLectures(pdf({ 1: contents, 3: ['1.1 方程'], 20: ['1.3 函数'] }, 30))
  assert.ok(!result.some((entry) => entry.key === 'section-1.2'), 'no guessed page for unresolved section')
  assert.ok(!result.some((entry) => entry.key === 'section-1.1'), 'an unknown end must not include the next section')
})

test('unique PDF page labels can map a text-only directory without guessing that printed and physical pages are equal', async () => {
  const h = harness()
  const pages = { 1: ['封面'], 2: ['目录', '1.1 方程........1', '1.2 不等式........4'] }
  const labels = ['封面', '目录', '1', '2', '3', '4', '5', '6']
  assert.deepEqual(ranges(await h.detectPdfLectures(pdf(pages, 8, labels))), [
    ['1.1 方程', 3, 5], ['1.2 不等式', 6, 8]
  ])
  assert.equal((await h.detectPdfLectures(pdf(pages, 8))).length, 0, 'no identity-page assumption')
  assert.equal((await h.detectPdfLectures(pdf(pages, 8, ['1', '1', '1', '2', '3', '4', '4', '6']))).length, 0,
    'duplicate page labels are ambiguous')
})

test('directory page labels that disagree with verified headings cannot redirect the missing chapter', async () => {
  const h = harness()
  const contents = ['目录', '1.1 方程........1', '1.2 不等式........4', '1.3 函数........7']
  const result = await h.detectPdfLectures(pdf({ 1: contents, 3: ['1.1 方程'], 10: ['1.3 函数'] }, 12,
    Array.from({ length: 12 }, (_, i) => String(i + 1))))
  assert.ok(!result.some((entry) => entry.key === 'section-1.2'))
})

test('full-width markers, dotted leaders, detached page digits and nested section levels remain readable', async () => {
  const h = harness()
  const entries = h.extractPdfContentsEntries(['目 录', '第一章 基础计算……２', '１．１', '一元二次方程 · · · ·', '２',
    '１．１．１ 配方法…………３', '１．２ 一元二次不等式 １０'])
  assert.deepEqual(plain(entries).map((entry) => [entry.key, entry.printedPage, entry.level]), [
    ['章-1', 2, 1], ['section-1.1', 2, 2], ['section-1.1.1', 3, 3], ['section-1.2', 10, 2]
  ])
  const result = await h.detectPdfLectures(pdf({ 1: ['目录', '第一章 基础计算……2', '1.1 方程……2', '1.1.1 配方法……3', '1.2 不等式……10'],
    2: ['第一章 基础计算', '1.1 方程'], 3: ['1.1.1 配方法'], 10: ['1.2 不等式'] }, 15))
  assert.deepEqual(ranges(result), [['第一章 基础计算', 2, 15], ['1.1 方程', 2, 9],
    ['1.1.1 配方法', 3, 9], ['1.2 不等式', 10, 15]])
})

test('repeated Chinese section numbers are scoped to their parent chapter', async () => {
  const h = harness()
  const result = await h.detectPdfLectures(pdf({
    1: ['目录', '第一章 计算........2', '第一节 方程........2', '第二章 函数........10', '第一节 图像........10'],
    2: ['第一章 计算', '第一节 方程'], 10: ['第二章 函数', '第一节 图像']
  }, 15))
  assert.deepEqual(plain(result).map((entry) => entry.key), ['章-1', '章-1/节-1', '章-2', '章-2/节-1'])
})

test('decimal exercises outside the catalog and titles from another section do not become chapter boundaries', async () => {
  const h = harness()
  const result = await h.detectPdfLectures(pdf({ 1: screenshotContents, ...body,
    5: ['3.5 计算练习'], 8: ['1.2 错误的小节标题'], 15: ['1.2 x=3']
  }))
  assert.equal(result.length, 10)
  assert.deepEqual(ranges(result).find(([title]) => title.startsWith('1.1')), ['1.1 一元二次方程', 2, 9])
})

test('an exercise decimal cannot become a section inside legacy lecture books', async () => {
  const h = harness()
  const result = await h.detectPdfLectures(pdf({
    1: ['目录', '第1讲 计算........2', '第2讲 函数........10'],
    2: ['第01讲 计算'], 6: ['31.5 尺，前九个节气日影长之和为85.5尺'], 10: ['第02讲 函数']
  }, 15))
  assert.deepEqual(ranges(result), [['第01讲 计算', 2, 9], ['第02讲 函数', 10, 15]])
})

test('existing Chinese punctuation and leading-zero lecture titles survive numeric normalization', async () => {
  const h = harness()
  const result = await h.detectPdfLectures(pdf({ 1: ['目录', '第一讲 方程（三）........2', '第二讲 函数（一）........10'],
    2: ['第一讲 方程（三）'], 10: ['第二讲 函数（一）']
  }, 15))
  assert.deepEqual(ranges(result), [['第一讲 方程（三）', 2, 9], ['第二讲 函数（一）', 10, 15]])
})

test('legacy numbered lectures, English lessons and topics remain supported while contents pages are excluded', async () => {
  const h = harness()
  for (const titles of [['第01讲 直线综合', '第02讲 圆的方程'], ['Lesson 1 Fractions', 'Lesson 2 Equations'], ['专题一 计算', '专题二 函数']]) {
    const result = await h.detectPdfLectures(pdf({ 1: ['目录', `${titles[0]}........3`, `${titles[1]}........8`],
      3: [titles[0]], 4: [titles[0]], 8: [titles[1]] }, 12))
    assert.deepEqual(ranges(result), [[titles[0], 3, 7], [titles[1], 8, 12]])
  }
  const result = await h.detectPdfLectures(pdf({ 2: ['第一讲 方程'], 4: new Error('unreadable page'), 8: ['第二讲 函数'] }, 12))
  assert.deepEqual(ranges(result), [['第一讲 方程', 2, 7], ['第二讲 函数', 8, 12]])
})

test('class textbook upload and direct PDF selection share the fixed detector and release their PDF handles', async () => {
  const h = harness()
  let destroyed = 0
  const document = pdf({ 1: screenshotContents, ...body })
  document.destroy = async () => { destroyed++ }
  h.window.pdfjsLib = { GlobalWorkerOptions: {}, getDocument: () => ({ promise: Promise.resolve(document) }) }
  const file = { name: '合成教材.pdf', size: 123, lastModified: 1, arrayBuffer: async () => new ArrayBuffer(0) }
  const uploaded = await h.detectPdfLecturesFromFile(file)
  const selected = await h.loadPdfSelectionItem(file)
  assert.equal(uploaded.length, 10)
  assert.deepEqual(plain(selected.lectures), plain(uploaded))
  assert.equal(destroyed, 2)
})
