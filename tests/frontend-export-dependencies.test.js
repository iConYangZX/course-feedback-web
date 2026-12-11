const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8')
const LOCAL_CAPTURE = '/vendor/html2canvas/html2canvas.min.js'

function harness() {
  const scripts = [], notices = [], downloads = [], captured = []
  const sheets = [{ textContent: '已生成的真实反馈', isConnected: true, dataset: { reportName: '已完成学生' }, querySelector: () => null }]
  const oldFailed = { src: `http://127.0.0.1:5188${LOCAL_CAPTURE}`, dataset: {} }
  const document = {
    scripts: [oldFailed], fonts: { ready: Promise.resolve() },
    addEventListener() {}, querySelectorAll: () => sheets,
    createElement(tag) {
      assert.equal(tag, 'script')
      return { dataset: {}, remove() { this.removed = true } }
    },
    head: { appendChild(script) { scripts.push(script) } }
  }
  const window = {}, navigator = {}
  const context = vm.createContext({ document, window, navigator, console, setTimeout, clearTimeout })
  vm.runInContext(source, context)
  const { state, els } = vm.runInContext('({ state, els })', context)
  state.feedbacks = [{ studentId: 'saved', feedback: '已完成的反馈必须保留' }]
  state.coursewareFiles = [{ name: '当前已上传课件.pdf' }]
  els.downloadImageReportBtn = { disabled: false }
  context.showToast = (message) => notices.push(message)
  context.downloadBlob = (blob, name) => downloads.push({ blob, name })
  function loadCapture(script = scripts.at(-1)) {
    window.html2canvas = async (sheet) => {
      captured.push(sheet)
      return { toBlob: (callback) => callback({ type: 'image/png', sheet }) }
    }
    script.onload()
  }
  return { context, window, navigator, document, state, els, scripts, notices, downloads, captured, sheets, loadCapture }
}

test('missing screenshot global recovers an already failed static script without refreshing or losing results', async () => {
  const h = harness()
  const feedbacks = h.state.feedbacks, files = h.state.coursewareFiles
  const pending = h.context.downloadImageReport()
  assert.equal(h.scripts.length, 1)
  assert.equal(h.scripts[0].src, LOCAL_CAPTURE)
  assert.equal(h.els.downloadImageReportBtn.disabled, true)
  assert.equal(h.downloads.length, 0)
  h.loadCapture()
  await pending
  assert.equal(h.downloads.length, 1)
  assert.equal(h.captured[0], h.sheets[0])
  assert.equal(h.els.downloadImageReportBtn.disabled, false)
  assert.equal(h.state.feedbacks, feedbacks)
  assert.equal(h.state.coursewareFiles, files)
})

test('concurrent exports share one local dependency load and an already available renderer does not reload', async () => {
  const h = harness()
  const first = h.context.renderImageReportBlob(h.sheets[0])
  const second = h.context.renderImageReportBlob(h.sheets[0])
  assert.equal(h.scripts.length, 1)
  h.loadCapture()
  await Promise.all([first, second])
  await h.context.renderImageReportBlob(h.sheets[0])
  assert.equal(h.scripts.length, 1)
  assert.equal(h.captured.length, 3)
})

test('failed local loading restores controls, keeps results, and permits a fresh click to recover', async () => {
  const h = harness()
  const feedbacks = h.state.feedbacks
  const failed = h.context.downloadImageReport()
  h.scripts[0].onerror()
  await failed
  assert.equal(h.els.downloadImageReportBtn.disabled, false)
  assert.equal(h.scripts[0].removed, true)
  assert.equal(h.downloads.length, 0)
  assert.equal(h.state.feedbacks, feedbacks)
  assert.match(h.notices[0], /报告已保留/)
  assert.doesNotMatch(h.notices[0], /刷新/)
  const retry = h.context.downloadImageReport()
  assert.equal(h.scripts.length, 2)
  h.loadCapture()
  await retry
  assert.equal(h.downloads.length, 1)
})

test('a load event without a renderer fails explicitly and a later attempt reloads instead of hanging', async () => {
  const h = harness()
  const initial = h.context.ensureHtml2CanvasReady()
  h.scripts[0].onload()
  await assert.rejects(initial, /本地截图组件未能加载/)
  const retry = h.context.ensureHtml2CanvasReady()
  assert.equal(h.scripts.length, 2)
  h.loadCapture()
  assert.equal(await retry, h.window.html2canvas)
})

test('Safari clipboard write starts in the original click while PNG waits for the local renderer', async () => {
  const h = harness()
  let writes = 0, clipboardImage
  h.window.ClipboardItem = class { constructor(types) { this.types = types } }
  h.navigator.clipboard = { write(items) {
    writes += 1
    return Promise.resolve(items[0].types['image/png']).then((blob) => { clipboardImage = blob })
  } }
  const button = { textContent: '复制图片', disabled: false }
  const pending = h.context.copyImageReport(h.sheets[0], button)
  assert.equal(writes, 1, 'no await may separate the click from clipboard.write')
  assert.equal(h.scripts.length, 1)
  assert.equal(clipboardImage, undefined)
  h.loadCapture()
  await pending
  assert.equal(clipboardImage.sheet, h.sheets[0])
  assert.equal(button.disabled, false)
  assert.equal(button.textContent, '复制图片')
  assert.equal(h.downloads.length, 0)
  assert.equal(h.notices.at(-1), '图片已复制')
})

test('teaching screenshots use the same recovery loader', async () => {
  const h = harness()
  h.els.teachingPanel = h.sheets[0]
  const pending = h.context.captureTeachingPanel()
  assert.equal(h.scripts[0].src, LOCAL_CAPTURE)
  h.loadCapture()
  await pending
  assert.equal(h.downloads.length, 1)
})

test('PDF and screenshot dependencies both retry from local assets after their static scripts failed', async () => {
  const h = harness()
  const pending = Promise.all([h.context.ensureJsPdfReady(), h.context.ensureHtml2CanvasReady()])
  assert.deepEqual(h.scripts.map((script) => script.src), ['/vendor/jspdf/jspdf.umd.min.js', LOCAL_CAPTURE])
  h.window.jspdf = { jsPDF: function () {} }
  h.scripts[0].onload()
  h.loadCapture(h.scripts[1])
  await pending
})
