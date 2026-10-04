const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8')

function element(select = false) {
  const classes = new Set()
  const listeners = new Map()
  let html = ''
  return { value: '', textContent: '', dataset: {}, disabled: false, files: [], listeners,
    get innerHTML() { return html },
    set innerHTML(value) {
      html = value
      if (select) this.value = (value.match(/<option value="([^"]*)" selected/) || [])[1] || ''
    },
    addEventListener(event, fn) { listeners.set(event, fn) },
    setAttribute() {},
    classList: { toggle(name, enabled) { enabled ? classes.add(name) : classes.delete(name) },
      add(name) { classes.add(name) }, remove(name) { classes.delete(name) }, contains(name) { return classes.has(name) } }
  }
}
function harness() {
  let id = 0
  const context = vm.createContext({ document: { addEventListener() {}, querySelector: () => ({ scrollIntoView() {} }) },
    window: { crypto: { randomUUID: () => `chapter-request-${++id}` } },
    FormData, Blob, TypeError, console, setTimeout, clearTimeout,
    setInterval: () => ++id, clearInterval() {} })
  vm.runInContext(source, context)
  const { state, els } = vm.runInContext('({ state, els })', context)
  const bindingSource = source.slice(source.indexOf('function bindEvents()'), source.indexOf('async function checkAccessStatus()'))
  for (const match of bindingSource.matchAll(/els\.(\w+)/g)) els[match[1]] = element()
  for (const key of ['lessonTitleInput', 'courseNoteInput', 'generationInstructionInput', 'templateInput', 'classLectureField', 'generationStatus', 'partialFeedbackNotice', 'resultNote', 'teachingApplyBar']) els[key] = element()
  els.classLectureSelect = element(true)
  els.modeButtons = []
  els.teachingTabs = []
  els.feedbackScopeSelect.value = 'individual'
  els.feedbackFormatSelect.value = 'text'
  els.lessonTitleInput.value = ''
  els.courseNoteInput.value = '老师补充原文'
  els.generationInstructionInput.value = '请保持温和语气'
  const classInfo = { id: 'class-a', materialMode: 'book', name: '合成班', grade: '高二', template: '模板',
    textbook: { id: 'book-a', lectures: [
      { title: '第01讲', startPage: 1, endPage: 28 },
      { title: '第02讲', startPage: 29, endPage: 55 },
      { title: '第03讲', startPage: 56, endPage: 84 },
      { title: '第04讲 直线综合', startPage: '85', endPage: '102' },
      { title: '第05讲 后续章节', startPage: 103, endPage: 126 }
    ] }, students: [{ id: 's1', name: '合成学生', remark: '学生原始备注' }] }
  state.classes = [classInfo]
  state.selectedClassId = classInfo.id
  context.showToast = () => {}
  context.isScoreRateStatisticsVisible = () => true
  context.buildClassSchedulePayload = () => ({ date: '2026-10-04', dateText: '2026年10月4日', timeSlot: '' })
  context.buildExitTestPayload = () => null
  context.renderImageReport = () => {}
  context.getSelectedCoursewareFiles = () => []
  context.bindEvents()
  context.renderClassLectureSelect()
  return { context, state, els, classInfo,
    select(value) { els.classLectureSelect.value = value; els.classLectureSelect.listeners.get('change')() } }
}
const success = { response: { ok: true, status: 200 }, data: { feedbacks: [{ studentId: 's1', name: '合成学生', feedback: '本讲真实反馈' }] } }

test('empty chapter choice does not silently select the first chapter or submit a request', async () => {
  const h = harness()
  assert.equal(h.els.classLectureSelect.value, '')
  assert.equal(h.context.getSelectedTextbookLecture(), null)
  assert.equal(h.context.buildGeneratePayload(), null)
  h.context.requestFeedbackGeneration = () => assert.fail('chapter must be selected')
  await h.context.generateFeedback()
})

test('re-render keeps chapter 04 and submits exactly physical pages 85–102 with a structured chapter identity', async () => {
  const h = harness()
  h.select('3')
  h.context.renderClassLectureSelect()
  h.context.renderClassLectureSelect()
  assert.equal(h.els.classLectureSelect.value, '3')
  let posted
  h.context.requestFeedbackGeneration = async (formData) => { posted = JSON.parse(formData.get('payload')); return success }
  await h.context.generateFeedback()
  assert.equal(posted.materialId, 'book-a')
  assert.deepEqual(posted.selectedPdfPages, Array.from({ length: 18 }, (_, i) => 85 + i))
  assert.deepEqual(posted.selectedCoursewareLecture, { title: '第04讲 直线综合', startPage: 85, endPage: 102 })
  assert.equal(posted.lessonTitle, '第04讲 直线综合')
  assert.match(posted.courseNote, /第04讲 直线综合（第 85-102 页）/)
  assert.match(posted.courseNote, /老师补充原文/)
})

test('selection ownership prevents indices leaking across classes or replacement textbooks', () => {
  const h = harness()
  h.select('3')
  h.state.classes.push({ ...h.classInfo, id: 'class-b' })
  h.state.selectedClassId = 'class-b'
  assert.equal(h.context.getSelectedTextbookLecture(), null)
  h.context.renderClassLectureSelect()
  assert.equal(h.els.classLectureSelect.value, '')
  h.select('3')
  h.state.classes[1].textbook = { ...h.classInfo.textbook, id: 'book-replacement' }
  assert.equal(h.context.getSelectedTextbookLecture(), null)
  h.context.renderClassLectureSelect()
  assert.equal(h.els.classLectureSelect.value, '')
})

test('chapter change invalidates old successes, partial retry and teaching snapshots without clearing teacher input', async () => {
  const h = harness()
  h.select('3')
  h.els.lessonTitleInput.value = '老师自定义主题'
  const payload = h.context.buildGeneratePayload()
  h.state.lastGeneratedPayload = payload
  h.state.feedbacks = success.data.feedbacks
  h.state.partialGeneration = { payload, formData: new FormData(), failedStudents: [{ studentId: 's2' }] }
  h.state.pendingTeachingApplication = { payload }
  h.select('4')
  h.context.requestFeedbackGeneration = () => assert.fail('old partial chapter must never be retried')
  await h.context.retryIncompleteFeedbacks()
  assert.equal(h.state.feedbacks.length, 0)
  assert.equal(h.state.partialGeneration, null)
  assert.equal(h.state.pendingTeachingApplication, null)
  assert.equal(h.state.lastGeneratedPayload, null)
  assert.equal(h.els.lessonTitleInput.value, '老师自定义主题')
  assert.equal(h.els.courseNoteInput.value, '老师补充原文')
  assert.equal(h.els.generationInstructionInput.value, '请保持温和语气')
  assert.equal(h.classInfo.students[0].remark, '学生原始备注')
})

for (const ending of ['success', 'error']) {
  test(`changing chapter during active generation ignores late ${ending} and keeps one request running at a time`, async () => {
    const h = harness()
    h.select('3')
    let resolveOld, rejectOld, reportProgress
    const requests = []
    h.context.requestFeedbackGeneration = (formData, onProgress) => {
      requests.push(JSON.parse(formData.get('payload')))
      reportProgress = onProgress
      if (requests.length === 1) return new Promise((resolve, reject) => { resolveOld = resolve; rejectOld = reject })
      return Promise.resolve(success)
    }
    const pending = h.context.generateFeedback()
    assert.equal(requests.length, 1)
    h.select('4')
    reportProgress({ feedbacks: success.data.feedbacks })
    await h.context.generateFeedback()
    assert.equal(requests.length, 1)
    assert.equal(h.els.generateBtn.disabled, true)
    assert.equal(h.state.feedbacks.length, 0)
    if (ending === 'success') resolveOld(success)
    else rejectOld(new Error('旧讲次失败不可覆盖新状态'))
    await pending
    assert.equal(h.state.feedbacks.length, 0)
    assert.equal(h.state.partialGeneration, null)
    assert.equal(h.state.pendingTeachingApplication, null)
    assert.equal(h.els.generateBtn.disabled, false)
    assert.equal(h.els.generationInstructionInput.value, '请保持温和语气')
    assert.doesNotMatch(h.els.generationStatus.textContent, /旧讲次失败/)
    await h.context.generateFeedback()
    assert.equal(requests.length, 2)
    assert.equal(requests[1].selectedCoursewareLecture.startPage, 103)
    assert.equal(requests[1].selectedCoursewareLecture.endPage, 126)
    assert.notEqual(requests[0].generationRequestId, requests[1].generationRequestId)
  })
}
