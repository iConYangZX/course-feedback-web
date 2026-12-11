const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const source = fs.readFileSync(require('node:path').join(__dirname, '../public/app.js'), 'utf8')
function setup() {
  const ctx = vm.createContext({ document: { addEventListener() {} }, console })
  vm.runInContext(source, ctx)
  const { state, els } = vm.runInContext('({state, els})', ctx)
  state.classes = [{ id: 'c1', name: '测试班', students: [{ id: 's1', name: '甲' }, { id: 's2', name: '乙' }, { id: 's3', name: '丙' }] }]
  state.selectedClassId = 'c1'
  state.classSchedule.timeSlot = '8-10'
  const messages = []
  ctx.showToast = (message) => messages.push(message)
  return { ctx, state, els, messages, classInfo: state.classes[0] }
}
test('personal access can sync without login, while public mode still requires authentication', () => {
  const { ctx, state } = setup()
  ctx.updateAccessState({ accessRequired: false, authenticated: false })
  assert.equal(state.access.authenticated, true)
  ctx.updateAccessState({ accessRequired: true, authenticated: false })
  assert.equal(state.access.authenticated, false)
})
test('attendance defaults to present and isolates date, time and class; saved sessions restore', () => {
  const { ctx, state, classInfo } = setup()
  assert.equal(ctx.getPresentStudents(classInfo).length, 3)
  ctx.getAttendanceDraft().statuses.s2 = 'absent'
  ctx.getAttendanceDraft().statuses.s3 = 'leave'
  assert.deepEqual(Array.from(ctx.getPresentStudents(classInfo), s => s.id), ['s1'])
  state.classSchedule.timeSlot = 'custom'
  state.classSchedule.customTime = '19:00—20:30'
  assert.equal(ctx.buildClassSchedulePayload().timeSlot, '19:00—20:30')
  assert.equal(ctx.getPresentStudents(classInfo).length, 3)
  state.classSchedule.timeSlot = '8-10'
  assert.equal(ctx.getPresentStudents(classInfo).length, 1)
  state.classSchedule.selectedDate = '2026-11-16'
  classInfo.attendanceRecords = [{ date: '2026-11-16', timeSlot: '8-10', students: [{ studentId: 's1', status: 'leave' }] }]
  assert.deepEqual(Array.from(ctx.getPresentStudents(classInfo), s => s.id), ['s2', 's3'])
})
test('disabled exit test ignores stale scores; enabled requires every present student and supports custom grades', () => {
  const { ctx, state, classInfo, messages } = setup()
  ctx.getAttendanceDraft().statuses.s2 = 'absent'
  ctx.getAttendanceDraft().statuses.s3 = 'leave'
  state.exitTest.scores.s2 = { score: 90 }
  assert.equal(ctx.buildExitTestPayload(classInfo), null)
  state.exitTest.enabled = true
  assert.equal(ctx.buildExitTestPayload(classInfo), false)
  assert.match(messages.pop(), /甲/)
  state.exitTest.mode = 'grade'
  state.exitTest.scores.s1 = { grade: '优秀+', customGrade: true }
  const payload = ctx.buildExitTestPayload(classInfo)
  assert.equal(payload.students.length, 1)
  assert.equal(payload.students[0].grade, '优秀+')
})
test('apply attendance upserts only matching lesson and keeps all attendance statuses', async () => {
  const { ctx, state, els, classInfo } = setup()
  els.applyAttendanceBtn = {}
  ctx.persistClasses = () => {}
  ctx.persistTeachingCache = () => {}
  ctx.saveFeedbackDataToServer = async () => true
  ctx.getAttendanceDraft().statuses.s3 = 'leave'
  await ctx.applyAttendance()
  assert.equal(classInfo.attendanceRecords.length, 1)
  assert.equal(classInfo.attendanceRecords[0].students[2].status, 'leave')
  await ctx.applyAttendance()
  assert.equal(classInfo.attendanceRecords.length, 1)
  state.classSchedule.timeSlot = '10-12'
  await ctx.applyAttendance()
  assert.equal(classInfo.attendanceRecords.length, 2)
  assert.equal(ctx.getClassSessionCount(classInfo, ctx.getClassSessionDates('c1')), 2)
})
test('backend normalization preserves attendance and history time without executing storage startup', () => {
  const server = fs.readFileSync(require('node:path').join(__dirname, '../server.js'), 'utf8')
  const body = server.slice(server.indexOf('function normalizeAttendanceRecords('), server.indexOf('\nfunction normalizeFeedbackOneProfiles('))
  const ctx = vm.createContext({ trim: value => String(value || '').trim() })
  vm.runInContext(body, ctx)
  const records = ctx.normalizeAttendanceRecords([{ date: '2026-11-15', timeSlot: '19:00—20:30', students: [{ studentId: 's1', name: '甲', status: 'leave' }] }])
  assert.equal(records[0].students[0].status, 'leave')
  assert.equal(records[0].timeSlot, '19:00—20:30')
  assert.match(server, /attendanceRecords: normalizeAttendanceRecords\(source.attendanceRecords\)/)
})
