'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { readFileSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { AsyncLocalStorage } = require('node:async_hooks')
const { PersistentResultCache } = require('../lib/persistent-result-cache')
const reuseHelpers = require('../lib/feedback-reuse')
const { stableJSON, digest, coursewareIdentity, studentFeedbackKey, validSavedFeedback } = reuseHelpers

const config = {
  provider: 'synthetic-provider', model: 'synthetic-model-v1',
  baseUrl: 'https://synthetic.invalid/v1', apiKey: 'synthetic-not-a-credential'
}

function lesson(count = 20) {
  const students = Array.from({ length: count }, (_, index) => ({
    id: `student-${index + 1}`, name: `合成学员${String(index + 1).padStart(2, '0')}`,
    performance: `个人总体评价${index + 1}`, keywords: `观察记录${index + 1}`,
    remark: `个人备注${index + 1}`, personality: '慢热', habit: '计算后检查', exitTestScore: `${80 + index}/100`
  }))
  return {
    feedbackScope: 'individual', feedbackFormat: 'text', template: '学生：{{学生姓名}}；表现：{{课堂表现}}',
    classId: 'synthetic-class-a', lessonTitle: '分数性质', lessonDate: '2026-01-01', lessonTime: '10:00-11:00',
    courseNote: '教师补充的约分过程', homework: '课后复核练习过程', generationInstruction: '',
    materialId: 'synthetic-material-a', selectedPdfPages: [1, 2],
    selectedCoursewareLecture: { title: '教材第一讲', startPage: 1, endPage: 2 },
    exitTest: {
      mode: 'score', totalScore: 100, selectedPdfPages: [1],
      students: students.map((student, index) => ({ id: student.id, name: student.name, score: 80 + index, absent: false, note: `作答记录${index + 1}` }))
    },
    students
  }
}

function material() {
  const buffer = Buffer.from('synthetic PDF bytes version one')
  return {
    name: '合成分数讲义.pdf', mime: 'application/pdf', buffer, sourceDigest: digest(buffer),
    selectedPdfPages: [1, 2], extractedText: '第1页：分数基本性质。第2页：约分练习。',
    visionImages: [{ pageNumber: 1, dataUrl: 'data:image/jpeg;base64,c3ludGhldGljLTE=' }]
  }
}

function completedFeedback(student, payload = lesson(1)) {
  const performanceText = `${student.name}的教师记录：${student.performance}；${student.keywords}；${student.remark}。`
  return {
    studentId: student.id, name: student.name,
    feedback: `${payload.lessonTitle}。${performanceText}`,
    templateFields: {
      courseContent: payload.lessonTitle, courseKnowledgePoint: payload.courseNote,
      performanceText, personalizedRemark: student.remark,
      learningSuggestion: `请${student.name}继续复核本课练习。`, subject: '数学'
    }
  }
}

function key(args = {}) {
  return studentFeedbackKey(args.owner || 'synthetic-owner-a', args.payload || lesson(1),
    args.identity || coursewareIdentity(material()), args.config || config)
}

test('stable keys canonicalize object order and undefined fields while retaining array order and value types', () => {
  assert.equal(stableJSON({ z: 1, a: { b: 2, a: 1 }, missing: undefined }), stableJSON({ a: { a: 1, b: 2 }, z: 1 }))
  assert.notEqual(stableJSON([1, 2]), stableJSON([2, 1]))
  assert.notEqual(stableJSON({ score: 0 }), stableJSON({ score: '0' }))
  const payload = lesson(1)
  const reordered = Object.fromEntries(Object.entries(payload).reverse())
  reordered.students = [Object.fromEntries(Object.entries(payload.students[0]).reverse())]
  assert.equal(key({ payload }), key({ payload: reordered }))
  assert.match(key(), /^[a-f0-9]{64}$/)
})

test('teacher-voice generation does not reuse feedback saved under the previous prompt contract', () => {
  const payload = lesson(1)
  const {
    generationRequestId, supportsGenerationProgress, supportsPartialFeedback,
    reuseUnchangedFeedbacks, feedbackIdentityRoster, materialId, coursewareMeta,
    clientPdfText, ...semanticInput
  } = payload
  const previousKey = digest(['student-feedback-v2', 'synthetic-owner-a', config.provider,
    config.baseUrl || '', config.model, coursewareIdentity(material()), semanticInput])
  assert.notEqual(key({ payload }), previousKey)
  assert.equal(key({ payload }), key({ payload: structuredClone(payload) }))
})

test('student feedback keys ignore transport and display metadata but include exact owner and provider identity', () => {
  const payload = lesson(1)
  const changedTransient = {
    ...payload, generationRequestId: 'another-request', supportsGenerationProgress: true, supportsPartialFeedback: true,
    reuseUnchangedFeedbacks: true, feedbackIdentityRoster: [{ id: 'another-id', name: '其他学员' }],
    materialId: 'same-content-new-catalog-entry', coursewareMeta: { name: 'renamed.pdf' }, clientPdfText: 'transport-only text'
  }
  assert.equal(key({ payload }), key({ payload: changedTransient }))
  assert.equal(key(), key({ config: { ...config, apiKey: 'rotated-synthetic-credential', keyName: 'new display label' } }))
  for (const args of [
    { owner: 'synthetic-owner-b' },
    { config: { ...config, provider: 'another-provider' } },
    { config: { ...config, model: 'synthetic-model-v2' } },
    { config: { ...config, baseUrl: 'https://another-synthetic.invalid/v1' } }
  ]) assert.notEqual(key(), key(args))
})

test('courseware identity tracks source content, selected pages, extracted text, image content and page identity', () => {
  const baseline = coursewareIdentity(material())
  const renamed = material()
  renamed.name = '同一内容的新文件名.pdf'
  assert.deepEqual(coursewareIdentity(renamed), baseline)
  const changes = [
    (file) => { file.sourceDigest = digest('new synthetic PDF bytes') },
    (file) => { file.selectedPdfPages = [2] },
    (file) => { file.extractedText += '新增加的课程事实。' },
    (file) => { file.visionImages[0].dataUrl += '-changed' },
    (file) => { file.visionImages[0].pageNumber = 2 }
  ]
  for (const change of changes) {
    const changed = material()
    change(changed)
    assert.notDeepEqual(coursewareIdentity(changed), baseline)
    assert.notEqual(key(), key({ identity: coursewareIdentity(changed) }))
  }
  const fromBuffer = material()
  delete fromBuffer.sourceDigest
  assert.deepEqual(coursewareIdentity(fromBuffer), baseline)
  fromBuffer.buffer = Buffer.from('another synthetic PDF')
  assert.notDeepEqual(coursewareIdentity(fromBuffer), baseline)
  const image = { isImage: true, dataUrl: 'data:image/png;base64,c3ludGhldGlj', extractedText: '' }
  assert.notDeepEqual(coursewareIdentity(image), coursewareIdentity({ ...image, dataUrl: `${image.dataUrl}-new` }))
  assert.deepEqual(coursewareIdentity({ files: [material(), image] }), [...baseline, ...coursewareIdentity(image)])
  assert.equal(coursewareIdentity(null), null)
})

test('changed teaching facts, selected chapter, template, scores and every student fact invalidate the key', () => {
  const changes = [
    ['course notes', (p) => { p.courseNote += '新增教师记录' }],
    ['lesson title', (p) => { p.lessonTitle = '分数加法' }],
    ['lesson date', (p) => { p.lessonDate = '2026-01-02' }],
    ['lesson time', (p) => { p.lessonTime = '11:00-12:00' }],
    ['homework', (p) => { p.homework = '补做本课练习' }],
    ['custom template', (p) => { p.template += '\n{{学习建议}}' }],
    ['generation instruction', (p) => { p.generationInstruction = '更详细描述个人记录' }],
    ['image output', (p) => { p.feedbackFormat = 'image' }],
    ['selected pages', (p) => { p.selectedPdfPages = [2] }],
    ['chapter name', (p) => { p.selectedCoursewareLecture.title = '第二讲' }],
    ['chapter boundaries', (p) => { p.selectedCoursewareLecture.endPage = 3 }],
    ['total score', (p) => { p.exitTest.totalScore = 120 }],
    ['test mode', (p) => { p.exitTest.mode = 'grade' }],
    ['test pages', (p) => { p.exitTest.selectedPdfPages = [2] }],
    ['score', (p) => { p.exitTest.students[0].score = 0 }],
    ['grade', (p) => { p.exitTest.students[0].grade = 'B' }],
    ['absence', (p) => { p.exitTest.students[0].absent = true }],
    ['test note', (p) => { p.exitTest.students[0].note = '更新的作答证据' }]
  ]
  for (const field of ['id', 'name', 'performance', 'keywords', 'remark', 'personality', 'habit', 'exitTestScore']) {
    changes.push([`student ${field}`, (p) => { p.students[0][field] += '-changed' }])
  }
  for (const [name, change] of changes) {
    const changed = lesson(1)
    change(changed)
    assert.notEqual(key({ payload: changed }), key(), name)
  }
})

test('saved feedback must contain the exact student identity, nonempty prose and all six string fields', () => {
  const student = lesson(1).students[0]
  const valid = completedFeedback(student)
  assert.equal(validSavedFeedback(valid, student), true)
  for (const invalid of [null, {}, { ...valid, studentId: 'foreign' }, { ...valid, name: '别人' },
    { ...valid, feedback: ' ' }, { ...valid, feedback: 1 }, { ...valid, templateFields: null }]) {
    assert.equal(validSavedFeedback(invalid, student), false)
  }
  for (const field of Object.keys(valid.templateFields)) {
    const missing = structuredClone(valid)
    delete missing.templateFields[field]
    assert.equal(validSavedFeedback(missing, student), false)
    missing.templateFields[field] = false
    assert.equal(validSavedFeedback(missing, student), false)
  }
})

async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'student-feedback-reuse-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  return directory
}

// Load only production function declarations. The server, credentials, user
// data, HTTP routes and real provider functions are never initialized.
function harness(directory) {
  const calls = [], reads = [], writes = [], progress = []
  const generationContext = new AsyncLocalStorage()
  const store = new PersistentResultCache({ directory })
  const read = store.get.bind(store), write = store.set.bind(store)
  store.get = async (cacheKey) => { reads.push(cacheKey); return read(cacheKey) }
  store.set = async (cacheKey, value) => { writes.push(cacheKey); return write(cacheKey, value) }
  const dependencies = {
    ...reuseHelpers, generationContext, studentFeedbackStore: store,
    FEEDBACK_BATCH_SIZE: 5, FEEDBACK_BATCH_CONCURRENCY: 2,
    normalizeFeedbacks: (feedbacks) => feedbacks,
    getUserFacingError: (error) => error.message,
    queueGenerationCheckpoint: async () => {},
    requestFeedbackBatch: async (payload, courseware, aiConfig, options) => {
      calls.push({ students: payload.students, exitTest: payload.exitTest, courseware, aiConfig })
      const feedbacks = payload.students.map((student) => completedFeedback(student, payload))
      if (options.onCompleted) options.onCompleted(feedbacks)
      return feedbacks
    }
  }
  const names = [
    'prepareFeedbackReuse', 'requestFeedbacks', 'activeGenerationContext', 'runWithGenerationContext',
    'throwIfGenerationStopped', 'buildFeedbackBatchPayload', 'getFeedbackIdentityRoster',
    'matchFeedbacksByStudent', 'hasConflictingFeedbackStudentName', 'escapeRegExp', 'trim'
  ]
  const source = readFileSync(path.join(__dirname, '../server.js'), 'utf8')
  const declarations = names.map((name) => {
    const match = source.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm'))
    assert.ok(match, `production function ${name} exists`)
    return match[0]
  }).join('\n')
  const create = vm.runInThisContext(`(function (dependencies) {
    const { ${Object.keys(dependencies).join(', ')} } = dependencies;
    ${declarations}
    return { ${names.join(', ')} };
  })`, { filename: 'synthetic-feedback-reuse-production-functions.js' })
  const api = create(dependencies)
  const run = (payload, options = {}) => {
    const context = { savings: { reusedStudents: 0 }, savedFeedbacks: [], signal: new AbortController().signal, ...options.context }
    return generationContext.run(context, async () => {
      const courseware = options.courseware || material(), aiConfig = options.config || config
      const reuse = await api.prepareFeedbackReuse(payload, courseware, aiConfig, options.owner || 'synthetic-owner-a')
      const result = await api.requestFeedbacks(payload, courseware, aiConfig, (snapshot) => progress.push(snapshot), reuse)
      return { reuse, result, context }
    })
  }
  return { ...api, run, store, generationContext, calls, reads, writes, progress }
}

test('twenty saved students survive restart: changing one student reuses nineteen and generates only that student', async (t) => {
  const directory = await temporaryDirectory(t)
  const first = harness(directory)
  const original = lesson()
  const seeded = await first.run(original)
  assert.equal(seeded.result.generatedStudentCount, 20)
  assert.equal(seeded.result.feedbacks.length, 20)
  assert.deepEqual(first.calls.flatMap((call) => call.students.map((student) => student.id)), original.students.map((student) => student.id))
  assert.equal(first.reads.length, 0, 'ordinary generation must not read the student cache')
  assert.equal((await fs.readdir(directory)).length, 20)

  const changed = lesson()
  changed.reuseUnchangedFeedbacks = true
  changed.generationRequestId = 'a-new-request'
  changed.students[7].remark = '只有这一名学生的新课堂事实'
  const restarted = harness(directory)
  const resumed = await restarted.run(changed)
  assert.equal(resumed.reuse.initialFeedbacks.length, 19)
  assert.equal(resumed.context.savings.reusedStudents, 19)
  assert.equal(resumed.result.generatedStudentCount, 1)
  assert.equal(resumed.result.batchCount, 1)
  assert.equal(resumed.result.partial, false)
  assert.deepEqual(restarted.calls.flatMap((call) => call.students.map((student) => student.id)), [changed.students[7].id])
  assert.deepEqual(resumed.result.feedbacks.map((item) => item.studentId), changed.students.map((student) => student.id))
  assert.equal(restarted.progress[0].completedStudents, 19)
  for (let index = 0; index < 20; index += 1) {
    if (index === 7) assert.match(resumed.result.feedbacks[index].feedback, /只有这一名学生的新课堂事实/)
    else assert.deepEqual(resumed.result.feedbacks[index], seeded.result.feedbacks[index])
  }

  const third = harness(directory)
  const completeReuse = await third.run(changed)
  assert.equal(completeReuse.reuse.initialFeedbacks.length, 20)
  assert.equal(completeReuse.result.generatedStudentCount, 0)
  assert.equal(completeReuse.result.batchCount, 0)
  assert.equal(third.calls.length, 0)
  assert.deepEqual(completeReuse.result.feedbacks, resumed.result.feedbacks)
})

test('an ordinary fresh generation never reads existing student reuse entries', async (t) => {
  const directory = await temporaryDirectory(t)
  await harness(directory).run(lesson())
  const fresh = harness(directory)
  const result = await fresh.run({ ...lesson(), reuseUnchangedFeedbacks: false })
  assert.equal(fresh.reads.length, 0)
  assert.equal(result.reuse.initialFeedbacks.length, 0)
  assert.equal(result.result.generatedStudentCount, 20)
  assert.equal(fresh.calls.flatMap((call) => call.students).length, 20)
})

test('changing course notes, chapter, template or material invalidates all students and owners remain isolated', async (t) => {
  const directory = await temporaryDirectory(t)
  await harness(directory).run(lesson())
  const changes = [
    ['course notes', (args) => { args.payload.courseNote += '新的课堂补充' }],
    ['chapter', (args) => { args.payload.selectedCoursewareLecture.title = '教材第二讲' }],
    ['template', (args) => { args.payload.template += '\n建议：{{学习建议}}' }],
    ['material', (args) => { args.courseware.extractedText += '新增的材料事实' }],
    ['owner', (args) => { args.owner = 'synthetic-owner-b' }],
    ['model', (args) => { args.config.model = 'synthetic-model-v2' }],
    ['provider', (args) => { args.config.provider = 'another-synthetic-provider' }]
  ]
  for (const [name, change] of changes) {
    const args = { payload: { ...lesson(), reuseUnchangedFeedbacks: true }, courseware: material(), config: { ...config }, owner: 'synthetic-owner-a' }
    change(args)
    const api = harness(directory)
    const prepared = await api.prepareFeedbackReuse(args.payload, args.courseware, args.config, args.owner)
    assert.equal(prepared.initialFeedbacks.length, 0, name)
    assert.equal(api.calls.length, 0, 'cache preparation itself performs no generation')
  }
  const unchanged = await harness(directory).prepareFeedbackReuse({ ...lesson(), reuseUnchangedFeedbacks: true }, material(), config, 'synthetic-owner-a')
  assert.equal(unchanged.initialFeedbacks.length, 20)
})

test('changing one student score invalidates only that student after production score filtering', async (t) => {
  const directory = await temporaryDirectory(t)
  await harness(directory).run(lesson())
  const payload = { ...lesson(), reuseUnchangedFeedbacks: true }
  payload.exitTest.students[12].score = 0
  const api = harness(directory)
  const { reuse, result } = await api.run(payload)
  assert.equal(reuse.initialFeedbacks.length, 19)
  assert.equal(result.generatedStudentCount, 1)
  assert.deepEqual(api.calls.flatMap((call) => call.students.map((student) => student.id)), [payload.students[12].id])
  assert.deepEqual(api.calls[0].exitTest.students, [payload.exitTest.students[12]])
})

test('class scope bypasses student cache reads and writes even when reuse is requested', async (t) => {
  const directory = await temporaryDirectory(t)
  await harness(directory).run(lesson())
  const api = harness(directory)
  const payload = { ...lesson(), feedbackScope: 'class', reuseUnchangedFeedbacks: true }
  const { reuse, result } = await api.run(payload)
  assert.equal(reuse.initialFeedbacks.length, 0)
  assert.equal(api.reads.length, 0)
  assert.equal(api.writes.length, 0)
  assert.equal(api.calls.length, 1)
  assert.equal(api.calls[0].students.length, 20)
  assert.equal(result.generatedStudentCount, 20)
})

test('cached identity conflicts are rejected without discarding other valid students', async (t) => {
  const directory = await temporaryDirectory(t)
  const api = harness(directory)
  const payload = { ...lesson(2), reuseUnchangedFeedbacks: true }
  const pending = await api.prepareFeedbackReuse(payload, material(), config, 'synthetic-owner-a')
  const conflicting = completedFeedback(payload.students[0], payload)
  conflicting.templateFields.performanceText = `${payload.students[1].name}的课堂表现被错误写入。`
  await pending.persistFeedback(conflicting)
  await pending.persistFeedback(completedFeedback(payload.students[1], payload))
  const { reuse, result } = await api.run(payload)
  assert.deepEqual(reuse.initialFeedbacks.map((item) => item.studentId), [payload.students[1].id])
  assert.equal(result.generatedStudentCount, 1)
  assert.deepEqual(api.calls.flatMap((call) => call.students.map((student) => student.id)), [payload.students[0].id])
})
