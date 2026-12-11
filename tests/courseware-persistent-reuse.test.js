const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { readFileSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { AsyncLocalStorage } = require('node:async_hooks')
const { PersistentResultCache } = require('../lib/persistent-result-cache')
const { AIResultCache } = require('../lib/ai-result-cache')
const { createCoursewareSummary, buildCoursewareSummaryChunks } = require('../lib/courseware-summary')
const { assertCoursewareEvidence } = require('../lib/courseware-evidence')

// Exercise production preparation without loading the server, stored accounts,
// a real provider, or the user's cache directory.
const source = readFileSync(path.join(__dirname, '../server.js'), 'utf8')
const declarations = ['prepareFeedbackCourseware', 'getCoursewareVisionImages', 'activeGenerationContext', 'runWithGenerationContext', 'throwIfGenerationStopped']
  .map((name) => {
    const match = source.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm'))
    assert.ok(match, `production function ${name} exists`)
    return match[0]
  }).join('\n')

async function cacheDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'courseware-persistent-reuse-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  return directory
}

function harness(directory, requestTeachingTextAI) {
  const generationContext = new AsyncLocalStorage()
  const dependencies = {
    requestTeachingTextAI, createCoursewareSummary, buildCoursewareSummaryChunks, assertCoursewareEvidence,
    coursewareSummaryCache: new AIResultCache(),
    coursewareFactsStore: new PersistentResultCache({ directory }),
    generationContext, FEEDBACK_BATCH_SIZE: 3, crypto
  }
  const prepare = new Function('dependencies', `const { ${Object.keys(dependencies).join(', ')} } = dependencies;\n${declarations}; return prepareFeedbackCourseware`)(dependencies)
  return { prepare, generationContext, store: dependencies.coursewareFactsStore }
}

const config = { provider: 'custom', model: 'synthetic-model-v1', baseUrl: 'https://synthetic.invalid/v1', apiKey: 'synthetic-not-a-credential' }

function material(count = 14) {
  const buffer = Buffer.from('synthetic source PDF bytes: version one')
  return {
    name: '合成分数讲义.pdf', mime: 'application/pdf', isImage: false,
    sourceDigest: crypto.createHash('sha256').update(buffer).digest('hex'), buffer,
    selectedPdfPages: Array.from({ length: count }, (_, index) => index + 1),
    visionImages: Array.from({ length: count }, (_, index) => ({
      pageNumber: index + 1, name: `page-${index + 1}.jpg`,
      dataUrl: `data:image/jpeg;base64,${Buffer.from(`synthetic page image ${index + 1}`).toString('base64')}`
    })),
    extractedText: Array.from({ length: count }, (_, index) => `第${index + 1}页：分数与数量关系，第${index + 1}组练习。\n`).join('')
  }
}

function lesson(count = 14, pages = 14) {
  return {
    materialId: 'synthetic-material-a', classId: 'synthetic-class-a', lessonDate: '2026-01-01',
    lessonTitle: '当天课程标题甲', courseNote: '当天教师补充甲', feedbackScope: 'student',
    selectedCoursewareLecture: { title: '教材第一讲', startPage: 1, endPage: pages },
    selectedPdfPages: Array.from({ length: pages }, (_, index) => index + 1),
    students: Array.from({ length: count }, (_, index) => ({ id: `synthetic-student-${index + 1}`, name: `合成学生${index + 1}`, note: '个别课堂记录' }))
  }
}

function recordProvider(calls) {
  return async (prompt, aiConfig, options) => {
    calls.push({ prompt, config: aiConfig, options })
    return `课件事实：原第 ${options.images.map((image) => image.pageNumber).join('、')} 页包含分数与数量关系。`
  }
}

test('three completed chunks survive restart and reuse the same PDF across class, date, material id, roster, and teacher notes', async (t) => {
  const directory = await cacheDirectory(t)
  const calls = []
  const firstProcess = harness(directory, recordProvider(calls))
  const first = await firstProcess.prepare(material(), config, lesson(), 'synthetic-owner-a')
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map((call) => call.options.images.length), [6, 6, 2])
  assert.equal(first.summaryStats.generatedChunks, 3)
  assert.equal(first.summaryStats.coveredImageCount, 14)

  const secondProcess = harness(directory, () => { throw new Error('restart must reuse saved facts') })
  const updatedLesson = {
    ...lesson(20), materialId: 'same-pdf-different-catalog-id', classId: 'synthetic-class-b', lessonDate: '2026-09-30',
    lessonTitle: '当天课程标题乙', courseNote: '当天教师补充乙',
    students: lesson(20).students.map((student) => ({ ...student, note: '新的个别课堂记录' }))
  }
  const reused = await secondProcess.prepare(material(), { ...config }, updatedLesson, 'synthetic-owner-a')
  assert.equal(calls.length, 3)
  assert.equal(reused.extractedText, first.extractedText)
  assert.equal(reused.summaryStats.generatedChunks, 0)
  assert.equal(reused.summaryStats.cacheHits, 3)
  assert.equal(reused.summaryStats.coveredImageCount, 14)
  assert.equal((await fs.readdir(directory)).length, 3)
})

test('persistent facts invalidate only for changed evidence, page selection, chapter, owner, or provider identity', async (t) => {
  const changes = [
    ['source PDF digest', (args) => { args.courseware.sourceDigest = crypto.createHash('sha256').update('new synthetic PDF source').digest('hex') }, 3],
    ['first page image', (args) => { args.courseware.visionImages[0].dataUrl += '-changed' }, 1],
    ['first page text', (args) => { args.courseware.extractedText = args.courseware.extractedText.replace('第1组练习', '修订后的第一组练习') }, 1],
    ['selected PDF pages', (args) => {
      args.courseware.selectedPdfPages = args.courseware.selectedPdfPages.slice(1)
      args.courseware.visionImages = args.courseware.visionImages.slice(1)
      args.courseware.extractedText = args.courseware.extractedText.split('\n').slice(1).join('\n')
      args.payload.selectedPdfPages = args.courseware.selectedPdfPages
    }, 3],
    ['chapter bounds', (args) => { args.payload.selectedCoursewareLecture.endPage = 15 }, 3],
    ['chapter identity', (args) => { args.payload.selectedCoursewareLecture.title = '教材第二讲' }, 3],
    ['model', (args) => { args.aiConfig.model = 'synthetic-model-v2' }, 3],
    ['provider', (args) => { args.aiConfig.provider = 'synthetic-other-provider' }, 3],
    ['provider URL', (args) => { args.aiConfig.baseUrl = 'https://another-synthetic.invalid/v1' }, 3],
    ['owner', (args) => { args.scope = 'synthetic-owner-b' }, 3]
  ]
  for (const [name, change, expectedCalls] of changes) {
    await t.test(name, async (t) => {
      const directory = await cacheDirectory(t)
      const calls = []
      await harness(directory, recordProvider(calls)).prepare(material(), config, lesson(), 'synthetic-owner-a')
      assert.equal(calls.length, 3)
      const args = { courseware: material(), aiConfig: { ...config }, payload: lesson(), scope: 'synthetic-owner-a' }
      change(args)
      const prepared = await harness(directory, recordProvider(calls)).prepare(args.courseware, args.aiConfig, args.payload, args.scope)
      assert.equal(calls.length, 3 + expectedCalls)
      assert.equal(prepared.summaryStats.generatedChunks, expectedCalls)
      assert.equal(prepared.summaryStats.cacheHits, 3 - expectedCalls)
    })
  }
})

test('a small lesson fitting one feedback batch creates no separate analysis call', async (t) => {
  const directory = await cacheDirectory(t)
  const { prepare } = harness(directory, () => { throw new Error('one batch must use the original evidence directly') })
  const courseware = material(6)
  assert.equal(await prepare(courseware, config, lesson(3, 6), 'synthetic-owner-a'), courseware)
  assert.deepEqual(await fs.readdir(directory), [])
})

test('a large roster analyzes a small image set once and a later small roster can reuse it', async (t) => {
  const directory = await cacheDirectory(t)
  const calls = []
  const first = await harness(directory, recordProvider(calls)).prepare(material(5), config, lesson(20, 5), 'synthetic-owner-a')
  assert.equal(calls.length, 1)
  assert.equal(first.summaryStats.generatedChunks, 1)
  assert.equal(first.summaryStats.coveredImageCount, 5)
  assert.deepEqual(first.visionImages, [])
  for (const count of [14, 3, 1]) {
    const reused = await harness(directory, recordProvider(calls)).prepare(material(5), config, lesson(count, 5), 'synthetic-owner-a')
    assert.equal(calls.length, 1, `${count} students must reuse the already analyzed images`)
    assert.equal(reused.summaryStats.cacheHits, 1)
    assert.equal(reused.summaryStats.generatedChunks, 0)
    assert.deepEqual(reused.visionImages, [])
  }
})

test('class feedback keeps a small image set in its single generation call', async (t) => {
  const directory = await cacheDirectory(t)
  const { prepare } = harness(directory, () => { throw new Error('class feedback is one batch') })
  const courseware = material(6)
  const payload = { ...lesson(20, 6), feedbackScope: 'class' }
  assert.equal(await prepare(courseware, config, payload, 'synthetic-owner-a'), courseware)
})

test('a tiny lesson with only some saved chunks does not generate the remaining facts', async (t) => {
  const directory = await cacheDirectory(t)
  const first = material(3)
  const second = material(3)
  second.name = '合成第二份课件.pdf'
  second.sourceDigest = crypto.createHash('sha256').update('second synthetic PDF').digest('hex')
  const combined = {
    name: '合成组合课件', files: [first, second],
    extractedText: `${first.extractedText}\n${second.extractedText}`,
    visionImages: [...first.visionImages, ...second.visionImages]
  }
  const calls = []
  const payload = { ...lesson(20, 3), selectedCoursewareLecture: undefined, selectedPdfPages: [] }
  await harness(directory, recordProvider(calls)).prepare(combined, config, payload, 'synthetic-owner-a')
  assert.equal(calls.length, 2)
  const [firstCachedFile] = await fs.readdir(directory)
  await fs.unlink(path.join(directory, firstCachedFile))
  const smallPayload = { ...payload, students: lesson(3, 3).students }
  const reused = await harness(directory, () => { throw new Error('partial cache must not trigger new analysis') }).prepare(combined, config, smallPayload, 'synthetic-owner-a')
  assert.equal(reused, combined)
  assert.equal((await fs.readdir(directory)).length, 1)
})

test('analysis prompts contain textbook facts and chapter boundaries without teacher remarks or student information', async (t) => {
  const directory = await cacheDirectory(t)
  const calls = []
  const payload = lesson()
  payload.lessonTitle = 'SYNTHETIC_PRIVATE_LESSON_TITLE'
  payload.courseNote = 'SYNTHETIC_PRIVATE_TEACHER_REMARK'
  payload.students[0].name = 'SYNTHETIC_PRIVATE_STUDENT_NAME'
  payload.students[0].note = 'SYNTHETIC_PRIVATE_STUDENT_NOTE'
  await harness(directory, recordProvider(calls)).prepare(material(), config, payload, 'synthetic-owner-a')
  for (const call of calls) {
    assert.doesNotMatch(call.prompt, /SYNTHETIC_PRIVATE_/)
    assert.match(call.prompt, /教材第一讲/)
    assert.match(call.prompt, /PDF 第 1-14 页/)
    assert.match(call.prompt, /分数与数量关系/)
  }
  for (const name of await fs.readdir(directory)) {
    const persisted = await fs.readFile(path.join(directory, name), 'utf8')
    assert.doesNotMatch(persisted, /SYNTHETIC_PRIVATE_|synthetic-not-a-credential/)
  }
})

test('a restart after one chunk fails regenerates only the failed chunk', async (t) => {
  const directory = await cacheDirectory(t)
  const groups = []
  const first = harness(directory, async (prompt, aiConfig, options) => {
    const group = options.images.map((image) => image.pageNumber).join(',')
    groups.push(group)
    if (options.images[0].pageNumber === 7) throw Object.assign(new Error('synthetic terminal failure'), { nonRetryable: true })
    return `saved facts: ${group}`
  })
  await assert.rejects(first.prepare(material(12), config, lesson(14, 12), 'synthetic-owner-a'), /synthetic terminal failure/)
  assert.deepEqual(groups.sort(), ['1,2,3,4,5,6', '7,8,9,10,11,12'])
  const calls = []
  const restarted = await harness(directory, recordProvider(calls)).prepare(material(12), config, lesson(20, 12), 'synthetic-owner-a')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].options.images.map((image) => image.pageNumber), [7, 8, 9, 10, 11, 12])
  assert.equal(restarted.summaryStats.cacheHits, 1)
  assert.equal(restarted.summaryStats.generatedChunks, 1)
  assert.equal(restarted.summaryStats.coveredImageCount, 12)
})

test('generation context records actual analysis requests and saved chunk reuse', async (t) => {
  const directory = await cacheDirectory(t)
  const calls = []
  const api = harness(directory, recordProvider(calls))
  const makeContext = () => ({ signal: new AbortController().signal, savings: { coursewareGeneratedChunks: 0, coursewareCacheHits: 0 } })
  const firstContext = makeContext()
  await api.generationContext.run(firstContext, () => api.prepare(material(), config, lesson(), 'synthetic-owner-a'))
  assert.deepEqual(firstContext.savings, { coursewareGeneratedChunks: 3, coursewareCacheHits: 0 })
  const reuseContext = makeContext()
  await api.generationContext.run(reuseContext, () => api.prepare(material(), config, lesson(20), 'synthetic-owner-a'))
  assert.deepEqual(reuseContext.savings, { coursewareGeneratedChunks: 0, coursewareCacheHits: 3 })
  assert.equal(calls.length, 3)
})
