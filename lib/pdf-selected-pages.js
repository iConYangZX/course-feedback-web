'use strict'

function selectedPageError(message, cause) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code: 'PDF_SELECTED_PAGES_UNREADABLE' })
}

async function extractSelectedPdfPages(buffer, selectedPages, options = {}) {
  if (!Array.isArray(selectedPages) || !selectedPages.length
    || selectedPages.some((page) => !Number.isInteger(Number(page)) || Number(page) < 1)) {
    throw selectedPageError('教材所选页码无效，请重新设置讲次页码。')
  }
  const pages = [...new Set(selectedPages.map(Number))].sort((left, right) => left - right)
  const selected = new Set(pages)
  const pageTexts = new Map()
  const failedPages = new Map()
  const parsePdf = options.pdfParse || require('pdf-parse')
  let result
  try {
    result = await parsePdf(buffer, {
      // pdf-parse still opens earlier pages, but only selected physical pages
      // are read. Never infer page boundaries from character counts.
      max: pages[pages.length - 1],
      pagerender: async (page) => {
        const number = page.pageNumber
        if (!selected.has(number)) return ''
        try {
          const content = await page.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false })
          let previousY
          let text = ''
          for (const item of content.items || []) {
            if (typeof item.str !== 'string') continue
            const y = item.transform && item.transform[5]
            if (text && (item.hasEOL || (previousY !== undefined && y !== previousY))) text += '\n'
            else if (text && !/\s$/.test(text)) text += ' '
            text += item.str
            previousY = y
          }
          pageTexts.set(number, text.trim())
          return ''
        } catch (error) {
          // pdf-parse swallows pagerender errors; retain them for strict checks.
          failedPages.set(number, error)
          return ''
        }
      }
    })
  } catch (error) {
    throw selectedPageError('无法精确读取教材所选页，请重新上传所选页的 PDF 或清晰图片。', error)
  }
  const totalPages = Number(result && result.numpages)
  if (!Number.isInteger(totalPages) || totalPages < 1) {
    throw selectedPageError('无法确认教材的实际页数，请重新上传 PDF。')
  }
  if (pages[pages.length - 1] > totalPages) {
    throw selectedPageError(`教材 PDF 共 ${totalPages} 页，所选第 ${pages[pages.length - 1]} 页超出范围，请重新设置讲次页码。`)
  }
  const unreadable = pages.filter((page) => failedPages.has(page) || !pageTexts.get(page))
  if (unreadable.length) {
    throw selectedPageError(`教材 PDF 所选第 ${unreadable.join('、')} 页无法精确读取文字，请上传这些页面的清晰 PDF 或图片。`, failedPages.get(unreadable[0]))
  }
  return {
    text: pages.map((page) => `第${page}页：${pageTexts.get(page)}`).join('\n\n'),
    source: 'pdf-selected-pages',
    pageCount: pages.length,
    totalPageCount: totalPages
  }
}

module.exports = { extractSelectedPdfPages }
