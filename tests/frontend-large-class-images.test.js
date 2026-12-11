const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8')
function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function element(select = false) {
  const classes = new Set(), listeners = new Map()
  let html = ''
  return {
    value: '', files: [], textContent: '', dataset: {}, disabled: false, listeners,
    get innerHTML() { return html },
    set innerHTML(value) {
      html = value
      if (select) this.value = (value.match(/<option value="([^"]*)" selected/) || [])[1] || ''
    },
    addEventListener(event, listener) { listeners.set(event, listener) },
    setAttribute() {}, getAttribute() { return null }, closest() { return null },
    classList: { toggle(name, enabled) { enabled ? classes.add(name) : classes.delete(name) },
      add(name) { classes.add(name) }, remove(name) { classes.delete(name) }, contains(name) { return classes.has(name) } }
  }
}
function harness(count = 2) {
  let id = 0
  const document = { addEventListener() {}, querySelector: () => ({ scrollIntoView() {} }), querySelectorAll: () => [], fonts: { ready: Promise.resolve() } }
  const window = { crypto: { randomUUID: () => `matrix-request-${++id}` } }
  const context = vm.createContext({ document, window, FormData, Blob, File, TypeError, console, setTimeout, clearTimeout,
    setInterval: () => ++id, clearInterval() {} })
  vm.runInContext(source, context)
  const { state, els } = vm.runInContext('({ state, els })', context)
  for (const match of source.matchAll(/els\.(\w+)/g)) els[match[1]] = element()
  els.modeButtons = []; els.teachingTabs = []
  els.classLectureSelect = element(true)
  els.feedbackScopeSelect.value = 'individual'
  els.feedbackFormatSelect.value = 'image'
  els.courseNoteInput.value = '老师保留的补充说明'
  els.generationInstructionInput.value = '老师保留的要求'
  const classes = ['a', 'b'].map((prefix) => ({
    id: `class-${prefix}`, name: `测试班${prefix}`, grade: '高二', materialMode: 'book', template: '数学反馈',
    students: Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${index + 1}`, name: `同名学生${index % 2}`, remark: `备注${prefix}${index}` })),
    textbook: { id: `book-${prefix}`, name: `教材${prefix}.pdf`, lectures: prefix === 'a'
      ? [{ title: '第04讲 直线综合', startPage: 85, endPage: 102 }, { title: '第05讲 圆的方程', startPage: 103, endPage: 127 }]
      : [{ title: '第01讲 数列通项', startPage: 3, endPage: 18 }, { title: '第02讲 等差数列', startPage: 19, endPage: 32 }] }
  }))
  state.classes = classes; state.selectedClassId = classes[0].id
  const notices = []
  context.showToast = (message) => notices.push(message)
  context.buildClassSchedulePayload = () => ({ date: '2026-10-21', dateText: '2026年10月21日', timeSlot: '' })
  context.buildExitTestPayload = () => null
  context.getSelectedCoursewareFiles = () => []
  context.render = () => { context.renderClassLectureSelect(); context.renderResults() }
  context.bindEvents()
  context.renderClassLectureSelect()
  function select(index) { els.classLectureSelect.value = String(index); els.classLectureSelect.listeners.get('change')() }
  function selectClass(classId) {
    els.classList.listeners.get('click')({ target: { closest(selector) { return selector === '[data-action="select-class"]' ? { dataset: { id: classId } } : null } } })
  }
  return { context, state, els, classes, document, window, notices, select, selectClass }
}
const response = (feedbacks, extra = {}) => ({ response: { ok: true, status: 200 }, data: { feedbacks, ...extra } })
const results = (payload) => payload.students.map((student) => ({ studentId: student.id, name: student.name,
  feedback: `【课堂内容】${payload.lessonTitle}。\n【学习重点】本讲内容。\n【课堂表现】身份 ${student.id} 对应的真实返回。` }))
const ids = (feedbacks) => Array.from(feedbacks, (item) => item.studentId)

for (const count of [2, 14, 20]) {
  test(`${count} students: the main button retries only missing IDs and exports distinct same-name image reports`, async () => {
    const h = harness(count), requests = []
    h.select(0)
    const firstCount = Math.ceil(count / 2)
    h.context.requestFeedbackGeneration = async (formData) => {
      const payload = JSON.parse(formData.get('payload')); requests.push(payload)
      return requests.length === 1
        ? response(results(payload).slice(0, firstCount), { partial: true })
        : response(results(payload).reverse())
    }
    await h.context.generateFeedback()
    const previous = h.state.feedbacks.map((item) => item.feedback)
    assert.equal(h.state.feedbacks.length, firstCount)
    assert.match(h.els.generateBtn.textContent, /仅重试未完成/)
    assert.equal(h.state.pendingTeachingApplication, null)
    assert.equal((h.els.imageReportPreview.innerHTML.match(/data-image-report-sheet/g) || []).length, firstCount)
    // Editing text after a partial result cannot change the already prepared retry snapshot.
    h.els.lessonTitleInput.value = '之后输入的其他主题'
    await h.context.generateFeedback()
    assert.deepEqual(requests[1].students.map((item) => item.id), h.classes[0].students.slice(firstCount).map((item) => item.id))
    const identityRoster = h.classes[0].students.map(({ id, name }) => ({ id, name }))
    assert.deepEqual(requests[0].feedbackIdentityRoster, identityRoster)
    assert.deepEqual(requests[1].feedbackIdentityRoster, identityRoster)
    assert.equal(requests[1].materialId, 'book-a')
    assert.equal(requests[1].lessonTitle, '第04讲 直线综合')
    assert.deepEqual(requests[1].selectedPdfPages, Array.from({ length: 18 }, (_, i) => i + 85))
    assert.notEqual(requests[0].generationRequestId, requests[1].generationRequestId)
    assert.deepEqual(Array.from(h.state.feedbacks.slice(0, firstCount), (item) => item.feedback), Array.from(previous))
    assert.deepEqual(ids(h.state.feedbacks), h.classes[0].students.map((item) => item.id))
    assert.equal(h.state.pendingTeachingApplication.feedbacks.length, count)
    assert.equal(h.state.partialGeneration, null)
    const html = h.els.imageReportPreview.innerHTML
    assert.doesNotMatch(html, /数列|之后输入的其他主题/)
    const sheets = [...html.matchAll(/data-report-name="([^"]*)" data-report-student-id="([^"]*)"/g)]
      .map((match) => ({ dataset: { reportName: match[1], reportStudentId: match[2] }, isConnected: true, textContent: '无需公式的合成报告', querySelector: () => null }))
    assert.equal(sheets.length, count)
    h.document.querySelectorAll = () => sheets
    const downloaded = []
    h.window.html2canvas = async (sheet) => ({ toBlob(callback) { callback({ type: 'image/png', studentId: sheet.dataset.reportStudentId }) } })
    h.context.downloadBlob = (blob, name) => downloaded.push({ blob, name })
    await h.context.downloadImageReport()
    assert.equal(downloaded.length, count)
    assert.equal(new Set(downloaded.map((item) => item.name)).size, count)
    downloaded.forEach(({ blob, name }, index) => {
      assert.equal(blob.studentId, `a-${index + 1}`)
      assert.ok(name.endsWith(`-a-${index + 1}.png`))
    })
    downloaded.length = 0
    h.window.html2canvas = async (sheet) => {
      if (sheet.dataset.reportStudentId === 'a-2') throw new Error('单张图片转换失败')
      return { toBlob(callback) { callback({ type: 'image/png', studentId: sheet.dataset.reportStudentId }) } }
    }
    await h.context.downloadImageReport()
    assert.equal(downloaded.length, count - 1)
    assert.ok(downloaded.every(({ blob }) => blob.studentId !== 'a-2'))
    assert.match(h.notices.at(-1), new RegExp(`已导出 ${count - 1} / ${count} 张`))
    assert.equal(h.els.downloadImageReportBtn.disabled, false)
  })

  test(`${count} students: changing class/material while streaming ignores old progress and completion despite matching names`, async () => {
    const h = harness(count), old = deferred(), requests = []
    let reportProgress
    h.select(0)
    h.context.requestFeedbackGeneration = (formData, onProgress) => {
      const payload = JSON.parse(formData.get('payload')); requests.push(payload)
      if (requests.length === 1) { reportProgress = onProgress; return old.promise }
      return Promise.resolve(response([...results(payload).reverse(), ...results(requests[0])]))
    }
    const pending = h.context.generateFeedback()
    reportProgress({ feedbacks: results(requests[0]).slice(0, 1) })
    assert.match(h.els.imageReportPreview.innerHTML, /直线综合/)
    h.selectClass('class-b')
    assert.equal(h.els.classLectureSelect.value, '')
    h.select(1)
    reportProgress({ feedbacks: results(requests[0]) })
    assert.equal(h.state.feedbacks.length, 0)
    assert.equal(h.els.imageReportPreview.innerHTML, '')
    await h.context.generateFeedback()
    assert.equal(requests.length, 1)
    old.resolve(response(results(requests[0])))
    await pending
    assert.equal(h.state.feedbacks.length, 0)
    await h.context.generateFeedback()
    assert.equal(requests[1].materialId, 'book-b')
    assert.deepEqual(requests[1].selectedPdfPages, Array.from({ length: 14 }, (_, i) => i + 19))
    assert.deepEqual(ids(h.state.feedbacks), h.classes[1].students.map((item) => item.id))
    assert.match(h.els.imageReportPreview.innerHTML, /第02讲 等差数列/)
    assert.doesNotMatch(h.els.imageReportPreview.innerHTML, /直线综合|身份 a-/)
    assert.equal(h.els.courseNoteInput.value, '老师保留的补充说明')
  })
}

test('identity validation rejects conflicting names, duplicate IDs and ambiguous name-only outputs without inventing reports', () => {
  const h = harness()
  const payload = { students: [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }, { id: 'c', name: '丙' }, { id: 'd', name: '丁' }] }
  const incoming = [
    { studentId: 'a', name: '乙', feedback: '错误姓名' },
    { studentId: 'b', name: '乙', feedback: '重复一' }, { studentId: 'b', name: '乙', feedback: '重复二' },
    { name: '丙', feedback: '重复姓名一' }, { name: '丙', feedback: '重复姓名二' },
    { studentId: 'd', feedback: '合法旧版缺姓名结果' }
  ]
  assert.deepEqual(ids(h.context.normalizeGeneratedFeedbacksForPayload(incoming, payload)), ['d'])
})

test('same-name exit-test scores use student IDs in the actual generation payload', () => {
  const h = harness(2)
  h.classes[0].students.forEach((student) => { student.name = '同名学生' })
  h.select(0)
  h.context.buildExitTestPayload = () => ({ mode: 'percent', totalScore: 100,
    students: [{ id: 'a-2', name: '同名学生', score: 98 }, { id: 'a-1', name: '同名学生', score: 61 }] })
  const payload = h.context.buildGeneratePayload()
  assert.deepEqual(Array.from(payload.students, (student) => student.exitTestScore), ['61/100', '98/100'])
  assert.equal(h.context.getExitTestScoreText(h.context.buildExitTestPayload(), '同名学生'), '')
})

for (const kind of ['textbook', 'exitTest']) {
  for (const ending of ['success', 'failure']) {
    for (const order of ['old-first', 'new-first']) {
    test(`${kind}: an old PDF ${ending} cannot overwrite current chapter detection (${order})`, async () => {
      const h = harness(), first = deferred(), second = deferred()
      const key = kind === 'textbook' ? 'classTextbookInput' : 'exitTestInput'
      const run = kind === 'textbook' ? h.context.handleClassTextbookChange : h.context.handleExitTestFileChange
      const a = new File(['A'], 'old.pdf', { type: 'application/pdf' })
      const b = new File(['B'], 'new.pdf', { type: 'application/pdf' })
      h.context.detectPdfLecturesFromFile = (file) => file === a ? first.promise : second.promise
      h.els[key].files = [a]; const pendingA = run()
      h.els[key].files = [b]; const pendingB = run()
      const lectures = [{ title: '新文件第一讲', startPage: 1, endPage: 5 }, { title: '新文件第二讲', startPage: 6, endPage: 10 }]
      if (order === 'new-first') { second.resolve(lectures); await pendingB }
      if (ending === 'success') first.resolve([{ title: '旧文件讲次', startPage: 1, endPage: 2 }])
      else first.reject(new Error('旧文件读取失败'))
      await pendingA
      if (order === 'old-first') {
        if (kind === 'exitTest') assert.equal(h.state.exitTest.detectingLectures, true)
        second.resolve(lectures); await pendingB
      }
      const selected = kind === 'textbook' ? h.state.classTextbook : h.state.exitTest
      assert.equal(selected.fileKey, h.context.getFileKey(b))
      assert.deepEqual(Array.from(selected.lectures, (lecture) => lecture.title), lectures.map((lecture) => lecture.title))
      assert.doesNotMatch(h.els.classTextbookStatus.textContent, /old.pdf|旧文件/)
    })
    }
  }
}

test('clearing a PDF or switching the class editor rejects late chapter detection and preserves the new status', async () => {
  const h = harness(), old = deferred()
  const file = new File(['old'], 'old.pdf', { type: 'application/pdf' })
  h.context.detectPdfLecturesFromFile = () => old.promise
  h.els.classTextbookInput.files = [file]
  const pending = h.context.handleClassTextbookChange()
  h.context.fillClassForm(h.classes[1])
  const newStatus = h.els.classTextbookStatus.textContent
  old.resolve([{ title: '旧章节', startPage: 1, endPage: 2 }]); await pending
  assert.equal(h.state.classTextbook.fileKey, '')
  assert.equal(h.els.classTextbookStatus.textContent, newStatus)

  const exit = deferred()
  h.context.detectPdfLecturesFromFile = () => exit.promise
  h.els.exitTestInput.files = [file]; const exitPending = h.context.handleExitTestFileChange()
  h.els.exitTestInput.files = []; await h.context.handleExitTestFileChange()
  exit.resolve([{ title: '旧测验1' }, { title: '旧测验2' }]); await exitPending
  assert.equal(h.state.exitTest.lectures.length, 0)
  assert.equal(h.state.exitTest.detectingLectures, false)
})

test('an empty exit-test chapter never silently chooses chapter one, and in-progress detection blocks submission', () => {
  const h = harness()
  h.state.exitTest.enabled = true
  h.state.exitTest.lectures = [{ title: '第一讲', startPage: 1, endPage: 2 }, { title: '第二讲', startPage: 3, endPage: 4 }]
  h.state.exitTest.selectedLectureIndex = ''
  assert.equal(h.context.getSelectedExitTestLecture(), null)
  h.els.exitTestInput.files = [new File(['test'], 'exit.pdf', { type: 'application/pdf' })]
  h.state.exitTest.detectingLectures = true
  // Use the original function rather than the generation harness stub.
  const build = vm.runInContext(`(${source.match(/function buildExitTestPayload\(classInfo\) \{[\s\S]*?\n\}\n\nfunction getSelectedExitTestLecture/)[0].replace(/\n\nfunction getSelectedExitTestLecture$/, '')})`, h.context)
  assert.equal(build(h.classes[0]), false)
  assert.match(h.notices.at(-1), /正在识别出门测讲次/)
})

for (const extension of ['txt', 'docx', 'pptx']) {
  test(`${extension}: detecting chapters leaves default upload as the full document and preserves explicit selection`, async () => {
    const h = harness()
    const file = new File(['synthetic document'], `course.${extension}`)
    const item = h.context.createCoursewareSelectionItem(file)
    h.state.pdfSelection.items = [item]
    h.context.renderPdfPageSelection = () => {}
    h.context.fetch = async () => ({ ok: true, json: async () => ({ pageCount: 20, lectures: [
      { title: '第一讲', startPage: 1, endPage: 10 }, { title: '第二讲', startPage: 11, endPage: 20 }
    ] }) })
    await h.context.detectCoursewareTextLectures([file])
    assert.equal(item.selectedLectureIndex, '')
    assert.deepEqual(Array.from(h.context.buildCoursewareSelectedPagesFromRange(item)), [])
    h.classes[0].materialMode = 'lesson'
    h.context.getSelectedCoursewareFiles = () => [file]
    let posted
    h.context.requestFeedbackGeneration = async (formData) => {
      posted = JSON.parse(formData.get('payload'))
      return response(results(posted))
    }
    await h.context.generateFeedback()
    assert.deepEqual(posted.coursewareMeta[0].selectedPdfPages, [])
    h.context.applyCoursewareLectureSelection(item, '1')
    assert.deepEqual(Array.from(h.context.buildCoursewareSelectedPagesFromRange(item)), Array.from({ length: 10 }, (_, index) => index + 11))
  })
}
