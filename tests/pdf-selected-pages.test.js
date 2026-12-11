'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const pdfParse = require('pdf-parse')
const { extractSelectedPdfPages } = require('../lib/pdf-selected-pages')

// A real PDF with deliberately unequal amounts of text per physical page:
// the old 1400-characters-per-page heuristic lands in a later chapter.
function makePdf(pageTexts) {
  const objects = new Map()
  objects.set(1, '<< /Type /Catalog /Pages 2 0 R >>')
  objects.set(2, `<< /Type /Pages /Count ${pageTexts.length} /Kids [${pageTexts.map((_, index) => `${4 + index * 2} 0 R`).join(' ')}] >>`)
  objects.set(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  pageTexts.forEach((text, index) => {
    const pageId = 4 + index * 2
    const escaped = text.replace(/[\\()]/g, '\\$&')
    const content = `BT /F1 12 Tf 30 740 Td (${escaped}) Tj ET`
    objects.set(pageId, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageId + 1} 0 R >>`)
    objects.set(pageId + 1, `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`)
  })
  let source = '%PDF-1.4\n'
  const offsets = [0]
  for (let id = 1; id <= objects.size; id += 1) {
    offsets[id] = Buffer.byteLength(source)
    source += `${id} 0 obj\n${objects.get(id)}\nendobj\n`
  }
  const xrefOffset = Buffer.byteLength(source)
  source += `xref\n0 ${objects.size + 1}\n0000000000 65535 f \n`
  for (let id = 1; id <= objects.size; id += 1) source += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`
  source += `trailer\n<< /Size ${objects.size + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(source)
}

const selectedPages = Array.from({ length: 18 }, (_, index) => index + 85)
const fullBook = makePdf(Array.from({ length: 110 }, (_, index) => {
  const page = index + 1
  if (page < 85) return `PREVIOUS_CHAPTER_PAGE_${page} ${'a'.repeat(35 + page % 7)}`
  if (page <= 102) return `STRAIGHT_LINE_LESSON_PAGE_${page} slope and intersection; parallel and perpendicular lines.`
  return `LATER_CHAPTER_PAGE_${page} ${'LATER_CHAPTER_CONTENT '.repeat(1200)}`
}))

function productionFunctions(names, extra = {}) {
  const dependencies = { ...require('../lib/courseware-evidence'), renderPdfPageImages: async () => ({ images: [] }), getPdftoppmPath: () => '', execFileAsync: async () => {}, pdfParse, extractSelectedPdfPages, ...extra }
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')
  const declarations = [...source.matchAll(/^((?:async )?function (\w+)\([^\n]*\) \{[\s\S]*?^\})/gm)]
    .filter((match) => !Object.hasOwn(dependencies, match[2])).map((match) => match[1]).join('\n')
  return new Function(...Object.keys(dependencies), `${declarations}; return { ${names.join(',')} }`)(...Object.values(dependencies))
}

test('real PDF 85-102 selection follows physical pages despite unequal text lengths', async () => {
  const exact = await extractSelectedPdfPages(fullBook, selectedPages)
  assert.equal(exact.totalPageCount, 110)
  assert.equal(exact.pageCount, 18)
  assert.equal(exact.source, 'pdf-selected-pages')
  for (const page of selectedPages) assert.ok(exact.text.includes(`第${page}页：STRAIGHT_LINE_LESSON_PAGE_${page}`))
  assert.doesNotMatch(exact.text, /PREVIOUS_CHAPTER|LATER_CHAPTER/)
  const old = productionFunctions(['sliceTextByApproxPages'])
  const full = await pdfParse(fullBook)
  assert.match(old.sliceTextByApproxPages(full.text, selectedPages), /LATER_CHAPTER/,
    'reproduces the reported wrong-chapter output from the old heuristic')
})

test('stored material read from disk reaches the real selected-page extractor without whole-book fallback', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'selected-pdf-test-'))
  const filePath = path.join(directory, 'stored-book.pdf')
  fs.writeFileSync(filePath, fullBook)
  try {
    const api = productionFunctions(['getStoredMaterialFile', 'normalizeCoursewareUploads', 'buildPlainPrompt'], {
      materialState: { items: [{ id: 'book-1', ownerId: 'owner-1', originalName: 'stored-book.pdf', mime: 'application/pdf', filePath }] },
      getDataOwnerId: () => 'owner-1',
      readMaterialBlob: async (material) => fs.readFileSync(material.filePath),
      ...require('../lib/compact-feedback'),
      ...require('../lib/feedback-instructions')
    })
    const storedFile = await api.getStoredMaterialFile({}, 'book-1')
    const payload = { selectedPdfPages: selectedPages, feedbackFormat: 'image', feedbackScope: 'individual', students: [{ id: 's1', name: '合成学生' }] }
    const courseware = await api.normalizeCoursewareUploads([], storedFile, payload)
    assert.deepEqual(courseware.selectedPdfPages, selectedPages)
    assert.match(courseware.extractedText, /第85页：STRAIGHT_LINE/)
    assert.match(courseware.extractedText, /第102页：STRAIGHT_LINE/)
    assert.doesNotMatch(courseware.extractedText, /LATER_CHAPTER|PREVIOUS_CHAPTER/)
    const prompt = api.buildPlainPrompt(payload, courseware)
    assert.match(prompt, /85-102/)
    assert.doesNotMatch(prompt, /LATER_CHAPTER|PREVIOUS_CHAPTER/)
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})

test('non-contiguous pages keep their physical labels and do not leak intervening chapters', async () => {
  const result = await extractSelectedPdfPages(fullBook, [102, 85, 102])
  assert.equal(result.pageCount, 2)
  assert.match(result.text, /^第85页/)
  assert.match(result.text, /第102页/)
  assert.doesNotMatch(result.text, /PAGE_86|PAGE_101|LATER_CHAPTER/)
})

test('out-of-range selection is rejected rather than silently returning the entire PDF', async () => {
  await assert.rejects(extractSelectedPdfPages(fullBook, [111]), (error) => {
    assert.equal(error.code, 'PDF_SELECTED_PAGES_UNREADABLE')
    assert.match(error.message, /110.*111.*超出范围/)
    return true
  })
})

test('unreadable selected pages never invoke the unrelated first-twelve-page OCR fallback', async () => {
  let ocrCalls = 0
  const api = productionFunctions(['extractPdfText'], {
    pdfParse: async (buffer, options) => {
      await options.pagerender({ pageNumber: 85, getTextContent: async () => ({ items: [] }) })
      return { numpages: 110, text: 'UNRELATED_FULL_BOOK_TEXT' }
    },
    extractPdfImageText: async () => { ocrCalls += 1; return { text: 'UNRELATED_FIRST_TWELVE_PAGES' } }
  })
  await assert.rejects(api.extractPdfText(Buffer.alloc(0), { selectedPdfPages: [85] }), /85.*无法精确读取/)
  assert.equal(ocrCalls, 0)
})

test('pdf-parse swallowed render failures and missing callbacks cannot become successful text', async () => {
  for (const mode of ['throw', 'missing']) {
    const parse = async (buffer, options) => {
      if (mode === 'throw') await options.pagerender({ pageNumber: 85, getTextContent: async () => { throw new Error('page stream corrupt') } })
      return { numpages: 110, text: 'not safe to use' }
    }
    await assert.rejects(extractSelectedPdfPages(Buffer.alloc(0), [85], { pdfParse: parse }), /85.*无法精确读取/)
  }
})

test('selected text retains late content and only requested pages perform text extraction', async () => {
  const visited = []
  const longText = `${'selected-page-fact '.repeat(2000)}SELECTED_PAGE_TAIL`
  const parse = async (buffer, options) => {
    assert.equal(options.max, 86)
    for (const pageNumber of [1, 84, 85, 86]) {
      await options.pagerender({ pageNumber, getTextContent: async () => {
        visited.push(pageNumber)
        return { items: [{ str: pageNumber === 86 ? longText : 'correct selected page', transform: [1, 0, 0, 1, 0, 20] }] }
      } })
    }
    return { numpages: 110 }
  }
  const result = await extractSelectedPdfPages(Buffer.alloc(0), [85, 86], { pdfParse: parse })
  assert.deepEqual(visited, [85, 86])
  assert.ok(result.text.endsWith('SELECTED_PAGE_TAIL'))
  assert.ok(result.text.length > 22000)
})

test('invalid selection cannot widen into a whole-document request', async () => {
  for (const pages of [[], [0], [-1], [1.5], ['bad'], [85, null]]) {
    await assert.rejects(extractSelectedPdfPages(Buffer.alloc(0), pages), /页码无效/)
  }
})
