'use strict'

function evidenceError(message) {
  return Object.assign(new Error(message), { code: 'COURSEWARE_EVIDENCE_INVALID', nonRetryable: true })
}

function resolveCoursewarePages(input, lecture) {
  if (input !== undefined && (!Array.isArray(input) || input.some((page) => !Number.isInteger(Number(page)) || Number(page) < 1))) {
    throw evidenceError('课件所选页码无效，请重新选择页面。')
  }
  const pages = [...new Set((input || []).map(Number))].sort((a, b) => a - b)
  if (!lecture) return pages
  if (Array.isArray(lecture)) {
    if (!lecture.length || lecture.some((item) => !item || typeof item !== 'object')) throw evidenceError('请选择有效的章节/讲次。')
    const allowed = [...new Set(lecture.flatMap((item) => resolveCoursewarePages([], item)))].sort((left, right) => left - right)
    const selected = new Set(pages)
    if (pages.length && (pages.length !== allowed.length || allowed.some((page) => !selected.has(page)))) {
      throw evidenceError('所选页面与多讲范围不一致，请重新选择讲次。')
    }
    return pages.length ? pages : allowed
  }
  const start = Number(lecture.startPage)
  const end = Number(lecture.endPage)
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
    throw evidenceError('所选讲次页码无效，请重新选择讲次。')
  }
  if (pages.some((page) => page < start || page > end)) throw evidenceError(`所选页面与讲次范围第 ${start}-${end} 页不一致，请重新选择讲次。`)
  return pages.length ? pages : Array.from({ length: end - start + 1 }, (_, index) => start + index)
}

function inspectPdfPageImages(images, pages) {
  const selected = new Set(pages)
  const seen = new Set()
  const normalized = images.map((image) => {
    if (image.buffer && (!Buffer.isBuffer(image.buffer) || !image.buffer.length)) throw evidenceError('PDF 页面图片为空，请重新读取课件。')
    const name = image.originalname || image.name || ''
    const named = String(name).match(/(?:^|[-_])page[-_](\d+)(?=[.\-_]|$)/i)
    const page = image.pageNumber === undefined ? Number(named && named[1]) : Number(image.pageNumber)
    if (!Number.isInteger(page) || page < 1 || (named && page !== Number(named[1]))) throw evidenceError('PDF 页面图片缺少可靠的原页码，请重新读取课件。')
    if (selected.size && !selected.has(page)) throw evidenceError(`收到所选范围外的第 ${page} 页图片，请重新选择讲次并读取课件。`)
    if (seen.has(page)) throw evidenceError(`PDF 第 ${page} 页图片重复，请重新读取课件。`)
    seen.add(page)
    return { ...image, pageNumber: page }
  })
  return { images: normalized.sort((a, b) => a.pageNumber - b.pageNumber), missingPages: pages.filter((page) => !seen.has(page)) }
}

function verifySelectedPageText(text, pages) {
  const source = String(text || '')
  const markers = [...source.matchAll(/第\s*(\d+)\s*页\s*[：:|｜]/g)]
  const selected = new Set(pages)
  if (selected.size && markers.some((marker) => !selected.has(Number(marker[1])))) {
    throw evidenceError('课件文字包含所选范围以外的页面，请重新读取所选讲次。')
  }
  // Unlabelled browser text cannot establish which physical pages it belongs to.
  if (selected.size && source.trim() && (!markers.length || source.slice(0, markers[0].index).trim())) {
    throw evidenceError('课件文字缺少原页码，无法确认选章范围，请重新读取课件。')
  }
  const readablePages = new Set()
  markers.forEach((marker, index) => {
    const body = source.slice(marker.index + marker[0].length, markers[index + 1]?.index ?? source.length)
    if (/[\p{L}=<>≤≥≠√∠]/u.test(body)) readablePages.add(Number(marker[1]))
  })
  return { text: source, readablePages }
}

function assertCoursewareEvidence(courseware, payload = {}) {
  if (!courseware) return
  const files = Array.isArray(courseware.files) && courseware.files.length ? courseware.files : [courseware]
  for (const file of files) {
    const chapters = payload.selectedCoursewareLectures || payload.selectedCoursewareLecture
    const pages = resolveCoursewarePages(file.selectedPdfPages, files.length === 1 ? chapters : null)
    if (files.length === 1 && Array.isArray(payload.selectedPdfPages) && payload.selectedPdfPages.length) {
      const requested = resolveCoursewarePages(payload.selectedPdfPages, chapters)
      if (JSON.stringify(pages) !== JSON.stringify(requested)) throw evidenceError('课件实际页面与本次选择不一致，请重新读取课件。')
    }
    const images = Array.isArray(file.visionImages) ? [...file.visionImages] : []
    if (file.isImage && file.dataUrl && pages.length === 1) images.push({ dataUrl: file.dataUrl, pageNumber: pages[0] })
    const checked = pages.length ? inspectPdfPageImages(images, pages) : { images }
    const { readablePages } = pages.length && !file.isImage ? verifySelectedPageText(file.extractedText, pages) : { readablePages: new Set() }
    if (pages.length) {
      const visiblePages = new Set(checked.images.map((image) => image.pageNumber))
      const missing = pages.filter((page) => !visiblePages.has(page) && !readablePages.has(page))
      if (missing.length) throw evidenceError(`课件第 ${missing.join('、')} 页缺少可读取的文字或页面图片，请重新读取这些页面。`)
    } else if (!String(file.extractedText || '').trim() && !images.length && !(file.isImage && file.dataUrl)) {
      throw evidenceError(`课件“${file.name || '未命名'}”没有可读取的文字或页面图片，请上传清晰课件。`)
    }
  }
}

function selectLabeledCoursewareText(text, pages) {
  if (!pages.length) return text
  const source = String(text || '')
  const markers = [...source.matchAll(/第\s*(\d+)\s*页\s*[：:|｜]/g)]
  if (!markers.length) throw evidenceError('这份课件没有可核对的实际页码，无法精确选择讲次；请上传所选讲次的 PDF、图片或带页码文字。')
  const selected = new Set(pages)
  const found = new Set()
  const parts = markers.flatMap((marker, index) => {
    const number = Number(marker[1])
    if (!selected.has(number)) return []
    if (found.has(number)) throw evidenceError(`课件第 ${number} 页标签重复，无法准确定位，请重新上传所选讲次。`)
    found.add(number)
    return [source.slice(marker.index, markers[index + 1]?.index ?? source.length)]
  })
  const missing = pages.filter((page) => !found.has(page))
  if (missing.length) throw evidenceError(`课件找不到所选第 ${missing.join('、')} 页，请重新设置讲次范围。`)
  return parts.join('\n').trim()
}

function sourceFormulaEvidence(text) {
  const lines = String(text || '').split(/\r?\n/)
  const selected = new Set()
  lines.forEach((line, index) => {
    if (/[=≤≥≠±√∥⊥∈∞]|\\(?:frac|sqrt|begin|sin|cos|tan)\b/.test(line)) {
      for (let nearby = Math.max(0, index - 1); nearby <= Math.min(lines.length - 1, index + 1); nearby++) selected.add(nearby)
    }
  })
  return [...selected].sort((a, b) => a - b).map((index) => lines[index]).join('\n').trim()
}

module.exports = { evidenceError, resolveCoursewarePages, inspectPdfPageImages, verifySelectedPageText, assertCoursewareEvidence, selectLabeledCoursewareText, sourceFormulaEvidence }
