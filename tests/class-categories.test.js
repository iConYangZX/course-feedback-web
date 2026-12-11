'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8')
const { studentFeedbackKey } = require('../lib/feedback-reuse')

function element() {
  const classes = new Set(), listeners = new Map()
  return { value: '', innerHTML: '', textContent: '', dataset: {}, files: [], listeners,
    addEventListener: (name, fn) => listeners.set(name, fn), setAttribute() {}, getAttribute: () => null, closest: () => null,
    classList: { toggle: (name, value) => value ? classes.add(name) : classes.delete(name),
      add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) }
  }
}

function harness() {
  const saved = new Map(), writes = [], notices = []
  let id = 0
  const context = vm.createContext({
    document: { addEventListener() {}, querySelector: () => null, fonts: { ready: Promise.resolve() } },
    window: { crypto: { randomUUID: () => `synthetic-${++id}` } }, console, Blob, setTimeout, clearTimeout,
    localStorage: { setItem: (key, value) => saved.set(key, value), getItem: (key) => saved.get(key) || null },
    fetch: async (url, options) => {
      assert.equal(url, '/api/feedback-data', 'no AI endpoint may be used')
      writes.push(JSON.parse(options.body))
      return { ok: true, json: async () => ({ ok: true, data: writes.at(-1) }) }
    }
  })
  vm.runInContext(source, context)
  const { state, els } = vm.runInContext('({ state, els })', context)
  for (const match of source.matchAll(/els\.(\w+)/g)) els[match[1]] = element()
  els.modeButtons = []; els.teachingTabs = []
  state.classes = [
    { id: 'regular', name: '旧班级', grade: '高一', template: '模板', materialMode: 'book', textbook: { id: 'book', lectures: [] },
      students: [{ id: 's1', name: '合成学生甲', performance: '表现良好', remark: '保留备注' }], attendanceRecords: [{ date: '2026-12-02' }] },
    { id: 'full', name: '全日制测试班', grade: '高三', classCategory: 'fullTime', students: [{ id: 's2', name: '合成学生乙' }] }
  ]
  state.selectedClassId = 'regular'
  state.editingClassId = 'regular'
  context.showToast = (message) => notices.push(message)
  context.renderImageReport = () => {}
  return { context, state, els, saved, writes, notices }
}

test('legacy classes default to regular and the sidebar separates categories with direct move actions', () => {
  const h = harness()
  h.context.renderClassList()
  assert.match(h.els.classList.innerHTML, /常规班/)
  assert.match(h.els.classList.innerHTML, /全日制/)
  assert.match(h.els.classList.innerHTML, /旧班级/)
  assert.doesNotMatch(h.els.classList.innerHTML, /全日制测试班/)
  assert.match(h.els.classList.innerHTML, /移至全日制/)
  h.state.classCategoryFilter = 'fullTime'
  h.context.renderClassList()
  assert.match(h.els.classList.innerHTML, /全日制测试班/)
  assert.doesNotMatch(h.els.classList.innerHTML, /旧班级/)
  assert.match(h.els.classList.innerHTML, /移至常规班/)
})

test('moving either direction persists category without changing students, textbook, remarks, feedback or current input', async () => {
  const h = harness(), original = h.state.classes[0]
  const students = original.students, textbook = original.textbook, attendance = original.attendanceRecords
  const feedbacks = [{ studentId: 's1', name: '合成学生甲', feedback: '保留已生成内容' }]
  h.state.feedbacks = feedbacks
  h.els.courseNoteInput.value = '尚未提交的教学补充'
  h.els.generationInstructionInput.value = '保留本次要求'
  await h.context.moveClassToCategory('regular', 'fullTime')
  assert.equal(original.classCategory, 'fullTime')
  assert.equal(h.state.classCategoryFilter, 'fullTime')
  assert.equal(h.writes[0].classes[0].classCategory, 'fullTime')
  assert.ok([...h.saved.values()].some((value) => value.includes('"classCategory":"fullTime"')))
  await h.context.moveClassToCategory('regular', 'regular')
  assert.equal(h.writes.at(-1).classes[0].classCategory, 'regular')
  assert.equal(original.students, students)
  assert.equal(original.textbook, textbook)
  assert.equal(original.attendanceRecords, attendance)
  assert.equal(original.students[0].remark, '保留备注')
  assert.equal(h.state.feedbacks, feedbacks)
  assert.equal(h.els.courseNoteInput.value, '尚未提交的教学补充')
  assert.equal(h.els.generationInstructionInput.value, '保留本次要求')
  assert.equal(h.writes.length, 2)
})

test('moving a different class does not change the current class, filter or time slot', async () => {
  const h = harness()
  h.state.classSchedule.timeSlot = '8-10'
  await h.context.moveClassToCategory('full', 'regular')
  assert.equal(h.state.selectedClassId, 'regular')
  assert.equal(h.state.classCategoryFilter, 'regular')
  assert.equal(h.state.classSchedule.timeSlot, '8-10')
  await h.context.moveClassToCategory('missing', 'fullTime')
  await h.context.moveClassToCategory('regular', 'unexpected')
  assert.equal(h.writes.length, 1)
})

test('class create/edit and reload retain category through the actual form and storage code', async () => {
  const h = harness()
  h.els.classNameInput.value = '旧班级'
  h.els.gradeSelect.value = '高一'
  h.els.studentListInput.value = '合成学生甲'
  h.els.templateInput.value = '模板'
  h.els.classMaterialModeSelect.value = 'book'
  h.els.classCategorySelect.value = 'fullTime'
  h.context.render = () => {}
  await h.context.saveClass()
  assert.equal(h.state.classes[0].classCategory, 'fullTime')
  h.state.classes = []; h.state.selectedClassId = ''
  h.context.loadClasses()
  assert.equal(h.state.classes[0].classCategory, 'fullTime')
  assert.equal(h.state.classCategoryFilter, 'fullTime')
  h.context.fillClassForm(h.state.classes[0])
  assert.equal(h.els.classCategorySelect.value, 'fullTime')
})

test('server normalization preserves class and history categories and safely defaults legacy or invalid values', () => {
  const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')
  const dependencies = { crypto }
  const functions = [...server.matchAll(/^((?:async )?function (\w+)\([^\n]*\) \{[\s\S]*?^\})/gm)].map((match) => match[1]).join('\n')
  const api = new Function('crypto', `${functions}; return { normalizeFeedbackClasses, normalizeTeachingClasses, normalizeFeedbackHistory }`)(dependencies.crypto)
  for (const normalize of [api.normalizeFeedbackClasses, api.normalizeTeachingClasses, api.normalizeFeedbackHistory]) {
    const input = [{ id: 'a', name: 'a', classCategory: 'fullTime' }, { id: 'b', name: 'b' }, { id: 'c', name: 'c', classCategory: 'invalid' }]
    assert.deepEqual(normalize(input).map((row) => row.classCategory), ['fullTime', 'regular', 'regular'])
  }
})

function renderReport(h, payload = {}) {
  return h.context.renderImageReportSheet({
    item: { studentId: 's1', name: '合成学生', scope: 'individual', feedback: '【课堂内容】本节复习方程。\n【学习重点】1、检查方程条件。\n【课堂表现】课堂总体表现良好，建议课后复核步骤。' },
    index: 0, reportDate: new Date('2026-12-02T00:00:00Z'),
    reportPayload: { mode: 'class', classId: 'regular', ...payload }, lessonTitle: '合成课程', homeworkText: '', reportScores: []
  })
}

test('full-time branding follows the report class rather than the currently selected class and updates without regenerating', () => {
  const h = harness()
  h.state.selectedClassId = 'full'
  const regular = renderReport(h)
  assert.doesNotMatch(regular, /data-report-logo|full-time-report/)
  assert.match(regular, /regular-class-report/)
  assert.match(regular, /aria-label="初高升学"/)
  assert.match(regular, /<span>初<\/span><span>高<\/span><span>升<\/span><span>学<\/span>/)
  h.state.selectedClassId = 'regular'
  const full = renderReport(h, { classId: 'full' })
  assert.match(full, /data-report-logo/)
  assert.match(full, /full-time-report/)
  assert.doesNotMatch(full, /regular-class-report|report-initial-mark/)
  assert.match(full, /report-school-brand[\s\S]*cangqiong-logo[\s\S]*<h2>/)
  assert.match(full, /升学帮/)
  h.state.classes[1].classCategory = 'regular'
  assert.doesNotMatch(renderReport(h, { classId: 'full', classCategory: 'fullTime' }), /data-report-logo/)
  assert.match(renderReport(h, { classId: 'full', classCategory: 'fullTime' }), /regular-class-report/)
  assert.match(renderReport(h, { classId: 'deleted-class', classCategory: 'fullTime' }), /data-report-logo/)
  assert.doesNotMatch(renderReport(h, { mode: 'oneOnOne', classId: 'full', classCategory: 'fullTime' }), /data-report-logo/)
  assert.doesNotMatch(renderReport(h, { mode: 'oneOnOne', classId: 'full' }), /report-initial-mark|regular-class-report/)
})

test('full-time time slots match the provided timetable while regular slots remain unchanged', () => {
  const h = harness()
  const regular = h.context.getClassTimeSlotGroups('regular').flatMap((group) => group.slots.map((slot) => slot[0]))
  assert.deepEqual(Array.from(regular), ['8-10', '10-12', '14-16', '16-18'])
  const full = Array.from(h.context.getClassTimeSlotGroups('fullTime').flatMap((group) => group.slots.map((slot) => slot[0])))
  for (const value of ['08:05-08:50', '09:00-09:45', '10:05-10:50', '11:00-11:45',
    '14:00-14:45', '14:55-15:40', '15:50-16:35', '16:45-17:30',
    '07:30-08:00', '18:40-19:30', '19:40-20:30', '20:40-21:40', '21:40-22:10', '19:00-20:30',
    '08:05-09:45', '10:05-11:45', '14:00-15:40', '15:50-17:30']) assert.ok(full.includes(value), value)
  assert.equal(full.length, 18)
})

test('regular and full-time selections restore independently, including custom time text', () => {
  const h = harness()
  h.state.classSchedule.timeSlot = 'custom'
  h.state.classSchedule.customTime = '19:15—20:45'
  h.context.syncClassTimeSlotOptions()
  h.state.selectedClassId = 'full'
  h.context.syncClassTimeSlotOptions()
  assert.equal(h.els.classTimeSlotSelect.value, '')
  assert.doesNotMatch(h.els.classTimeSlotSelect.innerHTML, /value="8-10"/)
  h.state.classSchedule.timeSlot = '10:05-11:45'
  h.context.syncClassTimeSlotOptions()
  h.state.selectedClassId = 'regular'
  h.context.syncClassTimeSlotOptions()
  assert.equal(h.els.classTimeSlotSelect.value, 'custom')
  assert.equal(h.state.classSchedule.customTime, '19:15—20:45')
  h.state.selectedClassId = 'full'
  h.context.syncClassTimeSlotOptions()
  assert.equal(h.context.buildClassSchedulePayload().timeSlot, '10:05-11:45')
})

test('changing presentation category does not invalidate reusable student AI feedback', () => {
  const payload = { students: [{ id: 's1', name: '合成学生' }], lessonTitle: '相同课程' }
  const key = (extra) => studentFeedbackKey('owner', { ...payload, ...extra }, null, { provider: 'synthetic', model: 'test' })
  assert.equal(key({}), key({ classCategory: 'regular' }))
  assert.equal(key({ classCategory: 'regular' }), key({ classCategory: 'fullTime' }))
})

test('image export waits for the local logo and refuses to silently export a missing brand', { timeout: 1000 }, async () => {
  const h = harness()
  let finishDecode, captures = 0
  let signalDecodeStarted
  const started = new Promise((resolve) => { signalDecodeStarted = resolve })
  const logo = { complete: false, naturalWidth: 0, decode: () => new Promise((resolve) => { finishDecode = resolve; signalDecodeStarted() }) }
  const sheet = { isConnected: true, querySelectorAll: () => [logo] }
  h.context.ensureHtml2CanvasReady = async () => async () => {
    captures++
    return { toBlob: (callback) => callback(new Blob(['synthetic'], { type: 'image/png' })) }
  }
  h.context.prepareImageReportMath = async () => {}
  const pending = h.context.renderImageReportBlob(sheet)
  await started
  assert.equal(captures, 0)
  logo.naturalWidth = 72; finishDecode()
  assert.equal((await pending).type, 'image/png')
  assert.equal(captures, 1)
  logo.complete = true; logo.naturalWidth = 0
  await assert.rejects(h.context.renderImageReportBlob(sheet), /标志加载失败/)
  assert.equal(captures, 1)
})
