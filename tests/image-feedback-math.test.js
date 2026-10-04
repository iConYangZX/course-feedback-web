const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8')
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const sheet = (text = '合成公式：\\(x=\\frac{1}{2}\\)') => ({ textContent: text, isConnected: true, dataset: { reportName: '合成测试' }, querySelector: () => null })
function harness() {
  const scriptListeners = new Map()
  const script = { dataset: {}, addEventListener: (type, fn) => scriptListeners.set(type, fn), removeEventListener: (type) => scriptListeners.delete(type) }
  const document = { addEventListener() {}, querySelector: () => script, querySelectorAll: () => [], fonts: { ready: Promise.resolve() } }
  const window = {}
  const context = vm.createContext({ document, window, console, setTimeout, clearTimeout })
  vm.runInContext(source, context)
  const els = vm.runInContext('els', context)
  const notices = [], captured = [], downloads = []
  context.showToast = (message) => notices.push(message)
  context.downloadBlob = (blob, name) => downloads.push({ blob, name })
  window.html2canvas = async (node) => { captured.push(node); return { toBlob: (callback) => callback({ type: 'image/png', node }) } }
  return { context, window, document, els, script, scriptListeners, notices, captured, downloads }
}
async function flush() { for (let i = 0; i < 20; i += 1) await Promise.resolve() }

test('export waits for MathJax startup, actual typesetting and document fonts before capturing PNG', async () => {
  const h = harness(), startup = deferred(), typeset = deferred(), fonts = deferred(), report = sheet()
  let typesetCalls = 0
  h.document.fonts.ready = fonts.promise
  h.window.MathJax = { startup: { promise: startup.promise }, typesetPromise: async ([node]) => { typesetCalls += 1; await typeset.promise; node.textContent = '排版后的公式' } }
  const pending = h.context.renderImageReportBlob(report)
  await flush()
  assert.equal(typesetCalls, 0)
  assert.equal(h.captured.length, 0)
  startup.resolve()
  await flush()
  assert.equal(typesetCalls, 1)
  assert.equal(h.captured.length, 0)
  typeset.resolve()
  await flush()
  assert.equal(h.captured.length, 0)
  fonts.resolve()
  assert.equal((await pending).type, 'image/png')
  assert.deepEqual(h.captured, [report])
  await h.context.renderImageReportBlob(report)
  assert.equal(typesetCalls, 1, 'reuse completed typesetting for later copy/export')
})

test('preview rendering schedules the real new sheets and clears old MathJax items in order', async () => {
  const h = harness(), old = sheet('旧公式'), fresh = sheet()
  let rendered = false
  const order = []
  h.els.imageReportPreview = { get innerHTML() { return '' }, set innerHTML(value) { rendered = true }, querySelectorAll: () => rendered ? [fresh] : [old] }
  h.els.imageReportPanel = { classList: { toggle() {} } }
  h.els.feedbackFormatSelect = { value: 'image' }
  const state = vm.runInContext('state', h.context)
  state.mode = 'class'
  state.feedbacks = [{ studentId: 's1', name: '合成学生', feedback: '\\(x=1\\)' }]
  state.lastGeneratedPayload = { mode: 'class', feedbackScope: 'individual', lessonDate: '2026-10-04', students: [{ id: 's1', name: '合成学生' }] }
  h.window.MathJax = { typesetClear(nodes) { assert.equal(nodes[0], old); order.push('clear') }, async typesetPromise(nodes) { assert.equal(nodes[0], fresh); order.push('typeset'); fresh.textContent = '排版结果' } }
  h.context.renderImageReport()
  await h.context.prepareImageReportMath(fresh)
  assert.deepEqual(order, ['clear', 'typeset'])
})

test('rapid report changes discard detached sheets and serialize MathJax work without editing a newer sheet', async () => {
  const h = harness(), first = sheet(), discarded = sheet(), current = sheet(), firstDone = deferred()
  const calls = []
  let active = 0, maximum = 0
  h.window.MathJax = { async typesetPromise([node]) {
    active += 1; maximum = Math.max(maximum, active); calls.push(node)
    if (node === first) await firstDone.promise
    node.textContent = '公式已排版'; active -= 1
  } }
  const one = h.context.prepareImageReportMath(first)
  await flush()
  const two = h.context.prepareImageReportMath(discarded)
  const rejected = assert.rejects(two, /报告内容已更新/)
  const three = h.context.prepareImageReportMath(current)
  discarded.isConnected = false
  firstDone.resolve()
  await Promise.all([one, rejected, three])
  assert.equal(maximum, 1)
  assert.deepEqual(calls, [first, current])
  assert.equal(discarded.textContent, '合成公式：\\(x=\\frac{1}{2}\\)')
})

test('a script still loading is awaited without a fixed deadline; failed loading prevents export', async () => {
  const h = harness(), report = sheet()
  h.window.MathJax = { tex: {} }
  const pending = h.context.renderImageReportBlob(report)
  await flush()
  assert.equal(h.captured.length, 0)
  assert.equal(h.scriptListeners.size, 2)
  h.window.MathJax = { async typesetPromise([node]) { node.textContent = '数学公式' } }
  h.scriptListeners.get('load')()
  await pending
  assert.equal(h.scriptListeners.size, 0)
  assert.equal(h.captured.length, 1)

  const failed = harness()
  failed.script.dataset.loadState = 'error'
  await assert.rejects(failed.context.renderImageReportBlob(sheet()), /公式排版组件加载失败/)
  assert.equal(failed.captured.length, 0)
})

for (const mode of ['rejection', 'raw-latex', 'math-error']) {
  test(`failed formula ${mode} shows an explicit error and never downloads a broken image`, async () => {
    const h = harness(), report = sheet()
    h.document.querySelectorAll = () => [report]
    h.els.downloadImageReportBtn = { disabled: false }
    h.window.MathJax = { async typesetPromise([node]) {
      if (mode === 'rejection') throw new Error('typeset broke')
      if (mode === 'math-error') { node.textContent = '错误'; node.querySelector = () => ({}) }
    } }
    await h.context.downloadImageReport()
    assert.equal(h.captured.length, 0)
    assert.equal(h.downloads.length, 0)
    assert.equal(h.els.downloadImageReportBtn.disabled, false)
    assert.match(h.notices[0], /公式.*排版/)
  })
}

test('ordinary Unicode reports remain exportable without MathJax and still wait for fonts', async () => {
  const h = harness(), report = sheet('1/3 + 1/2 = 5/6；x²+y²=1'), fonts = deferred()
  h.document.fonts.ready = fonts.promise
  const pending = h.context.renderImageReportBlob(report)
  await flush()
  assert.equal(h.scriptListeners.size, 0)
  assert.equal(h.captured.length, 0)
  fonts.resolve()
  await pending
  assert.equal(h.captured.length, 1)
})

test('a report replaced while fonts load cannot export stale student content', async () => {
  const h = harness(), report = sheet('普通报告'), fonts = deferred()
  h.document.fonts.ready = fonts.promise
  const pending = h.context.renderImageReportBlob(report)
  await flush()
  report.isConnected = false
  fonts.resolve()
  await assert.rejects(pending, /报告内容已更新/)
  assert.equal(h.captured.length, 0)
})

test('MathJax SVG output uses per-expression definitions so each exported equation is self-contained', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8')
  const config = html.match(/window\.MathJax = ([\s\S]*?)\n    <\/script>/)[1]
  const context = vm.createContext({ window: {} })
  vm.runInContext(`window.MathJax = ${config}`, context)
  assert.equal(context.window.MathJax.svg.fontCache, 'local')
})

test('PNG capture excludes only MathJax assistive MathML while preserving the visible SVG and page accessibility nodes', async () => {
  const h = harness(), report = sheet('排版完成的公式')
  const assistive = { localName: 'mjx-assistive-mml', textContent: '用于屏幕阅读器的公式' }
  h.window.html2canvas = async (node, options) => {
    assert.equal(node, report)
    assert.equal(options.ignoreElements(assistive), true)
    assert.equal(options.ignoreElements({ localName: 'mjx-container' }), false)
    assert.equal(options.ignoreElements({ localName: 'svg' }), false)
    assert.equal(options.ignoreElements({ localName: 'math' }), false)
    assert.equal(options.ignoreElements({ localName: 'div' }), false)
    return { toBlob: (callback) => callback({ type: 'image/png' }) }
  }
  await h.context.renderImageReportBlob(report)
  assert.equal(assistive.textContent, '用于屏幕阅读器的公式')
})

test('MathJax startup errors remain explicit and stop image capture', async () => {
  const h = harness(), startup = deferred()
  h.window.MathJax = { startup: { promise: startup.promise }, typesetPromise: () => assert.fail('failed startup cannot typeset') }
  const pending = h.context.renderImageReportBlob(sheet())
  const rejected = assert.rejects(pending, /公式排版组件初始化失败/)
  startup.reject(new Error('loader dependency failed'))
  await rejected
  assert.equal(h.captured.length, 0)
})
