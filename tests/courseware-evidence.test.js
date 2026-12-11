'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { AsyncLocalStorage } = require('node:async_hooks')
const evidence = require('../lib/courseware-evidence')
const { renderPdfPageImages } = require('../lib/pdf-page-images')
const { extractSelectedPdfPages } = require('../lib/pdf-selected-pages')
const { createCoursewareSummary } = require('../lib/courseware-summary')
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')
const image = (page) => ({ originalname: `courseware-0-page-${page}.jpg`, mimetype: 'image/jpeg', buffer: Buffer.from([255, 216, 255, page]), pageNumber: page })
const file = { originalname: '原始教材.pdf', mimetype: 'application/pdf', buffer: Buffer.from('synthetic scanned PDF') }
const lecture = { title: '直线综合', startPage: 85, endPage: 102 }

function load(overrides = {}) {
  const dependencies = {
    crypto, generationContext: new AsyncLocalStorage(),
    FEEDBACK_BATCH_SIZE: Number(source.match(/^const FEEDBACK_BATCH_SIZE = (\d+)$/m)[1]),
    ...evidence, ...require('../lib/compact-feedback'), ...require('../lib/feedback-instructions'), extractSelectedPdfPages, renderPdfPageImages,
    getPdftoppmPath: () => '', execFileAsync: async () => {},
    pdfParse: async (buffer, options = {}) => {
      if (options.pagerender) for (let pageNumber = 1; pageNumber <= Math.min(options.max, 110); pageNumber++) {
        await options.pagerender({ pageNumber, getTextContent: async () => ({ items: [{ str: `Source physical page ${pageNumber}: y=kx+b; k!=0`, transform: [1, 0, 0, 1, 0, 20] }] }) })
      }
      return { numpages: 110 }
    },
    ...overrides
  }
  const declarations = [...source.matchAll(/^((?:async )?function (\w+)\([^\n]*\) \{[\s\S]*?^\})/gm)]
    .filter((match) => !Object.hasOwn(dependencies, match[2])).map((match) => match[1]).join('\n')
  return new Function(...Object.keys(dependencies), `${declarations}; return { normalizeCourseware, normalizeCoursewareUploads, prepareFeedbackCourseware, buildUserContent }`)(...Object.values(dependencies))
}

test('selection and chapter conflicts, duplicate images and outside pages stop before analysis', async () => {
  const api = load({ pdfParse: async () => assert.fail('invalid scope must fail before reading or AI') })
  await assert.rejects(api.normalizeCourseware(file, { preserveFullText: true, selectedPdfPages: [103], selectedCoursewareLecture: lecture }), /不一致/)
  for (const images of [[image(85), image(103)], [image(85), image(85)]]) {
    await assert.rejects(api.normalizeCourseware(file, { preserveFullText: true, selectedPdfPages: [85, 86], pdfPageImages: images }), /范围外|重复/)
  }
  assert.deepEqual(evidence.resolveCoursewarePages([], lecture), Array.from({ length: 18 }, (_, i) => i + 85))
})

test('multi-lecture evidence uses the exact page union, rejects omitted or extra pages and deduplicates overlap', async () => {
  const lectures = [{ title: '第一讲', startPage: 2, endPage: 3 }, { title: '第三讲', startPage: 8, endPage: 9 }]
  assert.deepEqual(evidence.resolveCoursewarePages([], lectures), [2, 3, 8, 9])
  assert.deepEqual(evidence.resolveCoursewarePages([9, 2, 3, 8, 2], lectures), [2, 3, 8, 9])
  for (const pages of [[2, 3], [2, 3, 5, 8, 9], [1, 2, 3, 8, 9]]) {
    assert.throws(() => evidence.resolveCoursewarePages(pages, lectures), /多讲范围不一致/)
  }
  assert.deepEqual(evidence.resolveCoursewarePages([], [{ startPage: 2, endPage: 5 }, { startPage: 3, endPage: 4 }]), [2, 3, 4, 5])
  assert.throws(() => evidence.resolveCoursewarePages([], [null]), /有效/)
  assert.throws(() => evidence.resolveCoursewarePages([], []), /有效/)
  assert.throws(() => evidence.resolveCoursewarePages([], [{ startPage: 9, endPage: 2 }]), /无效/)
  const payload = { students: [{ id: 's1', name: '合成学生' }], selectedPdfPages: [2, 3, 8, 9], selectedCoursewareLectures: lectures }
  const api = load()
  const courseware = await api.normalizeCoursewareUploads([], file, payload)
  assert.deepEqual(courseware.selectedPdfPages, [2, 3, 8, 9])
  evidence.assertCoursewareEvidence(courseware, payload)
  assert.match(courseware.extractedText, /Source physical page 2/)
  assert.match(courseware.extractedText, /Source physical page 8/)
  assert.doesNotMatch(courseware.extractedText, /Source physical page [4567]:/)
  const prompt = api.buildUserContent(payload, courseware)[0].text
  assert.match(prompt, /selectedChapters/)
  assert.match(prompt, /第一讲/)
  assert.match(prompt, /第三讲/)
  assert.match(prompt, /不能只写第一讲/)
  assert.throws(() => evidence.assertCoursewareEvidence({ ...courseware, selectedPdfPages: [2, 3] }, payload), /多讲范围不一致/)
})

test('text-only browser data never replaces the selected physical PDF source', async () => {
  const result = await load().normalizeCourseware(file, {
    preserveFullText: true, selectedPdfPages: [85, 102],
    clientPdfText: '第103页：下一讲圆的方程，不能使用这个过期浏览器数据。'
  })
  assert.match(result.extractedText, /Source physical page 85/)
  assert.match(result.extractedText, /Source physical page 102/)
  assert.doesNotMatch(result.extractedText, /103|圆的方程/)
})

test('complete scanned page images remain usable without OCR text, while stale outside text is rejected', async () => {
  const api = load({ pdfParse: async () => assert.fail('complete visual evidence does not need another parse') })
  const options = { preserveFullText: true, selectedPdfPages: [85, 86], pdfPageImages: [image(86), image(85)] }
  const result = await api.normalizeCourseware(file, { ...options, clientPdfText: '第85页： 第86页：' })
  assert.deepEqual(result.visionImages.map((entry) => entry.pageNumber), [85, 86])
  assert.ok(result.visionImages.every((entry) => entry.dataUrl.startsWith('data:image/jpeg;base64,')))
  await assert.rejects(api.normalizeCourseware(file, { ...options, clientPdfText: '第103页：圆方程' }), /范围以外/)
})

test('a standalone courseware photo remains usable with a one-page selection and no OCR text', async () => {
  const api = load({ extractImageText: async () => '' })
  const normalized = await api.normalizeCourseware({ originalname: '课堂板书-page-7.jpg', mimetype: 'image/jpeg', buffer: image(1).buffer }, {
    preserveFullText: true, selectedPdfPages: [1]
  })
  const prepared = await api.prepareFeedbackCourseware(normalized, {}, {})
  assert.equal(prepared.isImage, true)
  assert.ok(prepared.dataUrl.startsWith('data:image/jpeg;base64,'))
  const content = api.buildUserContent({ students: [{ id: 's1', name: '合成学生' }], feedbackScope: 'individual' }, prepared)
  const sent = content.filter((part) => part.type === 'input_image')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].image_url, prepared.dataUrl)
  assert.equal(sent[0].detail, 'high')
  assert.ok(content.some((part) => part.type === 'input_text' && part.text.includes(prepared.name)))
})

test('labeled slide and text selections use exact boundaries instead of character-count page estimates', async () => {
  const original = `第1页：${'前一讲。'.repeat(500)}第2页：x+y=3，所选直线条件。第3页：下一讲内容。`
  const result = await load().normalizeCourseware({ originalname: '带页码课件.txt', mimetype: 'text/plain', buffer: Buffer.from(original) }, {
    preserveFullText: true, selectedPdfPages: [2]
  })
  assert.equal(result.extractedText, '第2页：x+y=3，所选直线条件。')
  assert.throws(() => evidence.selectLabeledCoursewareText('没有页码的一整本教材正文', [85]), /没有可核对的实际页码/)
})

test('missing scanned pages are rendered from the original PDF with exact page numbers and no OCR substitution', async () => {
  const renderedPages = []
  const tempDirectories = []
  const api = load({
    pdfParse: async (buffer, options) => {
      for (const pageNumber of [85, 86, 87]) await options.pagerender({ pageNumber, getTextContent: async () => ({ items: [] }) })
      return { numpages: 110 }
    },
    getPdftoppmPath: () => 'synthetic-pdftoppm',
    execFileAsync: async (command, args) => {
      assert.equal(command, 'synthetic-pdftoppm')
      const page = Number(args[args.indexOf('-f') + 1])
      assert.equal(args[args.indexOf('-l') + 1], String(page))
      assert.equal(args[args.indexOf('-scale-to') + 1], '1600')
      assert.deepEqual(fs.readFileSync(args.at(-2)), file.buffer)
      renderedPages.push(page)
      tempDirectories.push(path.dirname(args.at(-1)))
      fs.writeFileSync(`${args.at(-1)}.jpg`, image(page).buffer)
    }
  })
  const result = await api.normalizeCourseware(file, { preserveFullText: true, selectedPdfPages: [85, 86, 87], pdfPageImages: [image(85)] })
  assert.deepEqual(renderedPages.sort((a, b) => a - b), [86, 87])
  assert.deepEqual(result.visionImages.map((entry) => entry.pageNumber), [85, 86, 87])
  assert.equal(result.extractedText, '')
  assert.ok(tempDirectories.every((directory) => !fs.existsSync(directory)))
})

test('partial render failures list only pages still missing and never claim a complete chapter', async () => {
  const api = load({
    pdfParse: async () => ({ numpages: 110 }),
    renderPdfPageImages: async () => ({ images: [image(86)], missingPages: [87] })
  })
  await assert.rejects(api.normalizeCourseware(file, { preserveFullText: true, selectedPdfPages: [85, 86, 87], pdfPageImages: [image(85)] }), (error) => {
    assert.equal(error.code, 'COURSEWARE_EVIDENCE_INVALID')
    assert.match(error.message, /第 87 页缺少/)
    assert.doesNotMatch(error.message, /85|86|减少.*学生/)
    return true
  })
})

test('page labels alone cannot pass the evidence gate or trigger AI, and actual selected pages must match the payload', async () => {
  const api = load({ requestTeachingTextAI: async () => assert.fail('invalid evidence must never reach AI') })
  await assert.rejects(api.prepareFeedbackCourseware({ name: '扫描.pdf', selectedPdfPages: [85, 86], extractedText: '第85页：85 第86页：86', visionImages: [] }, {}, {}), /85、86.*缺少/)
  await assert.rejects(api.prepareFeedbackCourseware({ name: '错章.pdf', selectedPdfPages: [103], extractedText: '第103页：圆方程' }, {}, { selectedPdfPages: [85] }), /实际页面.*不一致/)
})

test('formula and nearby conditions survive lossy summaries verbatim without an extra model request', async () => {
  const sourceText = '第85页：两直线斜率存在时\nk_1*k_2=-1\n才可用此条件判垂直；竖直线需单独讨论。\n第86页：圆的一般方程\nx^2+y^2+Dx+Ey+F=0\n当 D^2+E^2-4F>0 时表示圆。'
  let requests = 0
  const summarized = await createCoursewareSummary({ name: '公式条件.pdf', extractedText: sourceText }, async () => { requests++; return '本节学习直线与圆。' })
  assert.equal(requests, 1)
  for (const line of sourceText.split('\n')) assert.ok(summarized.extractedText.includes(line))
  assert.equal(summarized.summaryStats.coveredTextChars, sourceText.length)
  assert.match(summarized.extractedText, /文字提取辅助片段.*可能丢失绝对值、上下标.*不得.*覆盖.*原图核对/)
  assert.doesNotMatch(summarized.extractedText, /优先核对以下原文/)
})

test('PDF text that lost absolute-value bars is labelled auxiliary without replacing the image-grounded summary', async () => {
  const extractedText = '第102页：定义 d(A,B)=x1-x2+y1-y2 为两点之间的折线距离。'
  const checkedSummary = '原图中的折线距离定义为 d(A,B)=|x1-x2|+|y1-y2|，两个坐标差都取绝对值。'
  const result = await createCoursewareSummary({ name: '直线综合.pdf', extractedText, visionImages: [{ name: 'page-102.jpg', pageNumber: 102, dataUrl: 'data:image/jpeg;base64,synthetic-page' }] }, async () => checkedSummary)
  assert.ok(result.extractedText.includes(checkedSummary))
  assert.ok(result.extractedText.indexOf(checkedSummary) < result.extractedText.indexOf('文字提取辅助片段'))
  assert.match(result.extractedText, /PDF 提取可能丢失绝对值、上下标/)
  assert.doesNotMatch(result.extractedText, /优先核对以下原文/)
})

test('PDF rendering has at most two active pages and cleans temporary resources after failure', async () => {
  let active = 0
  let peak = 0
  const directories = new Set()
  const result = await renderPdfPageImages(file.buffer, [85, 86, 87, 88], {
    command: 'synthetic-pdftoppm', execFile: async (command, args) => {
      active++
      peak = Math.max(peak, active)
      directories.add(path.dirname(args.at(-1)))
      await new Promise(setImmediate)
      active--
      const page = Number(args[args.indexOf('-f') + 1])
      if (page === 87) throw new Error('synthetic render failure')
      fs.writeFileSync(`${args.at(-1)}.jpg`, image(page).buffer)
    }
  })
  assert.equal(peak, 2)
  assert.deepEqual(result.images.map((entry) => entry.pageNumber), [85, 86, 88])
  assert.deepEqual(result.missingPages, [87])
  assert.ok([...directories].every((directory) => !fs.existsSync(directory)))
})
