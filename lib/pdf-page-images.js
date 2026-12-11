'use strict'

const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

async function renderPdfPageImages(buffer, pages, { command, execFile } = {}) {
  const selected = [...new Set(pages)].sort((a, b) => a - b)
  if (selected.some((page) => !Number.isInteger(page) || page < 1)) throw new TypeError('Invalid PDF page selection')
  if (!selected.length || !command || typeof execFile !== 'function') return { images: [], missingPages: selected }
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feedback-selected-pdf-'))
  const images = new Map()
  let next = 0
  try {
    const source = path.join(directory, 'source.pdf')
    await fs.writeFile(source, buffer)
    await Promise.all(Array.from({ length: Math.min(2, selected.length) }, async () => {
      while (next < selected.length) {
        const page = selected[next++]
        const prefix = path.join(directory, `page-${page}`)
        try {
          await execFile(command, ['-jpeg', '-r', '120', '-scale-to', '1600', '-f', String(page), '-l', String(page), '-singlefile', source, prefix], {
            timeout: 30000, maxBuffer: 1024 * 1024
          })
          const content = await fs.readFile(`${prefix}.jpg`)
          if (content.length < 3 || content[0] !== 0xff || content[1] !== 0xd8 || content[2] !== 0xff) continue
          images.set(page, { originalname: `courseware-0-page-${page}.jpg`, mimetype: 'image/jpeg', buffer: content, pageNumber: page })
        } catch { /* Preserve successful pages and report only those still missing. */ }
      }
    }))
    return { images: selected.filter((page) => images.has(page)).map((page) => images.get(page)), missingPages: selected.filter((page) => !images.has(page)) }
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
}

module.exports = { renderPdfPageImages }
