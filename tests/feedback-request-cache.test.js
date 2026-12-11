'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const express = require('express')
const multer = require('multer')
const { GenerationProgress } = require('../lib/generation-progress')
const compactFeedback = require('../lib/compact-feedback')
const { normalizeAIProviderError } = require('../lib/ai-provider-error')

const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')
const route = source.slice(source.indexOf("app.post('/api/generate-feedback'"), source.indexOf('\nasync function generateFeedbackResult'))
const browserSource = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8')
const defaultTemplate = new Function(`return ${browserSource.match(/const DEFAULT_TEMPLATE = (\[[\s\S]*?\]\.join\('\\n'\))/)[1]}`)()
const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

async function harness(t, overrides = {}) {
  const app = express()
  const calls = []
  const usageState = {}
  const cache = new Map()
  let parsedCount = 0
  const secondParsed = deferred()
  const dependencies = { ...require('../lib/courseware-evidence'),
    app, crypto, GenerationProgress, ...compactFeedback, normalizeAIProviderError,
    upload: multer({ storage: multer.memoryStorage() }),
    console: { error() {} },
    requireAccessMiddleware: (req, res, next) => {
      req.accessSession = { accountId: req.headers['x-test-account'] || 'cache-test-account', role: 'user', dailyLimit: 10 }
      next()
    },
    parsePayload: (raw) => {
      const parsed = JSON.parse(raw)
      if (++parsedCount === 2) secondParsed.resolve()
      return parsed
    },
    getAIConfig: () => ({ provider: 'custom', apiKey: 'synthetic', model: 'fixture-model' }),
    usageState, DAILY_LIMIT: 10, writeUsageState: async () => {},
    generationRequestCache: cache,
    FEEDBACK_BATCH_SIZE: 3, FEEDBACK_BATCH_CONCURRENCY: 3,
    GENERATION_REQUEST_CACHE_TTL_MS: 900000, GENERATION_REQUEST_CACHE_MAX_ENTRIES: 100,
    JSON_HEARTBEAT_INTERVAL_MS: 12000, JSON_HEARTBEAT_CHUNK_SIZE: 32, JSON_HEARTBEAT_INITIAL_CHUNK_SIZE: 64,
    requestAI: async (payload, courseware) => {
      calls.push({ ids: payload.students.map((student) => student.id), text: courseware?.extractedText })
      return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        feedbacks: payload.students.map((student) => ({
          studentId: student.id, name: student.name,
          templateFields: {
            courseContent: '本节课学习直线距离与对称。', courseKnowledgePoint: '1、点到直线距离\n2、点的对称\n3、轨迹',
            performanceText: `${student.name}能联立方程求交点，表现良好。PROVIDER_${student.id}`,
            personalizedRemark: student.remark || '', learningSuggestion: '注意距离公式的绝对值。', subject: '数学'
          }
        }))
      }) } }] }
    },
    waitForRetry: async () => {},
    ...overrides
  }
  const declarations = [...source.matchAll(/^((?:async )?function (\w+)\([^\n]*\) \{[\s\S]*?^\})/gm)]
    .filter((match) => !Object.hasOwn(dependencies, match[2])).map((match) => match[1]).join('\n')
  new Function(...Object.keys(dependencies), `${declarations}\n${route}`)(...Object.values(dependencies))
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  const request = (payload, files = [], account = '') => {
    const form = new FormData()
    form.append('payload', JSON.stringify(payload))
    for (const file of files) form.append(file.field || 'courseware', new Blob([file.text], { type: 'text/plain' }), file.name || 'lesson.txt')
    return fetch(`http://127.0.0.1:${server.address().port}/api/generate-feedback`, {
      method: 'POST', body: form, headers: account ? { 'x-test-account': account } : undefined
    }).then(async (response) => ({ status: response.status, result: JSON.parse(await response.text()) }))
  }
  return { request, calls, usageState, cache, secondParsed }
}

function payload(count, id) {
  return {
    generationRequestId: id, supportsPartialFeedback: true,
    mode: 'class', feedbackScope: 'individual', feedbackFormat: 'image', template: defaultTemplate,
    lessonTitle: '直线综合', selectedPdfPages: [85, 86],
    selectedCoursewareLecture: { title: '直线综合', startPage: 85, endPage: 86 },
    students: Array.from({ length: count }, (_, index) => ({ id: `s${index + 1}`, name: `合成缓存学生${index + 1}`, performance: '表现良好' }))
  }
}

test('concurrent 20-student reconnects during stored-material loading share one generation and one usage charge', async (t) => {
  const enteredRead = deferred()
  const releaseRead = deferred()
  let readCalls = 0
  const api = await harness(t, {
    getStoredMaterialFile: async () => {
      readCalls += 1
      enteredRead.resolve()
      await releaseRead.promise
      return { originalname: 'stored-lesson.txt', mimetype: 'text/plain', buffer: Buffer.from('第85页：直线距离。第86页：点的对称。') }
    }
  })
  t.after(() => releaseRead.resolve())
  const input = { ...payload(20, 'same-logical-request'), materialId: 'stored-book' }
  const first = api.request(input)
  await enteredRead.promise
  const reconnect = api.request(input)
  await api.secondParsed.promise
  await new Promise(setImmediate)
  const concurrentReads = readCalls
  const conflict = await api.request({ ...input, lessonTitle: '不同的章节' })
  assert.equal(conflict.status, 409, 'conflicting inputs must also be rejected while the original is still loading')
  assert.equal(conflict.result.feedbacks, undefined)
  releaseRead.resolve()
  const [initial, joined] = await Promise.all([first, reconnect])
  assert.equal(concurrentReads, 1, 'cache reservation must precede asynchronous stored-material loading')
  assert.equal(api.calls.length, 7, '20 students need seven three-person batches, never two independent generations')
  for (const response of [initial, joined]) {
    assert.equal(response.result.error, undefined)
    assert.equal(response.result.feedbacks.length, 20)
    assert.equal(response.result.usage.used, 1)
    assert.ok(response.result.feedbacks.every((item) => item.feedback.includes(`PROVIDER_${item.studentId}`)))
  }
  assert.deepEqual(Object.values(api.usageState).flatMap(Object.values), [1])
})

test('a 14-student request ID cannot replay another chapter, grade, or different attachment', async (t) => {
  const api = await harness(t)
  const input = payload(14, 'content-bound-request')
  const file = { name: 'same-name.txt', text: '第85页：AAAA直线。第86页：点的对称。' }
  const initial = await api.request(input, [file])
  assert.equal(initial.result.feedbacks.length, 14)
  assert.equal(api.calls.length, 5)
  const scoreChanged = structuredClone(input)
  scoreChanged.students[0].exitTestScore = '85/100'
  const variants = [
    [{ ...input, selectedPdfPages: [103, 104], selectedCoursewareLecture: { title: '圆的方程', startPage: 103, endPage: 104 } }, file],
    [scoreChanged, file],
    [input, { ...file, text: '第85页：BBBB新课。第86页：点的对称。' }]
  ]
  for (const [changed, attachment] of variants) {
    const response = await api.request(changed, [attachment])
    assert.equal(response.status, 409)
    assert.match(response.result.error || '', /请求.*内容|内容.*请求/)
    assert.equal(response.result.feedbacks, undefined)
  }
  assert.equal(api.calls.length, 5, 'conflicting retries never trigger new provider requests')
  assert.deepEqual(Object.values(api.usageState).flatMap(Object.values), [1])

  // Transport capability flags and JSON property order do not change teaching
  // inputs, so an older reconnect still receives the completed logical result.
  const reordered = Object.fromEntries(Object.entries(input).reverse())
  reordered.supportsPartialFeedback = false
  const replay = await api.request(reordered, [file])
  assert.equal(replay.result.feedbacks.length, 14)
  assert.equal(replay.result.usage.used, 1)
  assert.equal(api.calls.length, 5)
  const otherAccount = await api.request(input, [file], 'other-account')
  assert.equal(otherAccount.result.feedbacks.length, 14)
  assert.equal(otherAccount.result.usage.used, 1)
  assert.equal(api.calls.length, 10, 'separate accounts never share a generated result')
})

test('a failed usage write preserves completed feedback and reconnects without another AI call or increment', async (t) => {
  let writes = 0
  const api = await harness(t, {
    writeUsageState: async () => {
      writes += 1
      throw new Error('synthetic persistence outage after memory update')
    }
  })
  const input = payload(20, 'completed-with-storage-outage')
  const file = { name: 'lesson.txt', text: '第85页：点到直线的距离。第86页：点的对称。' }
  const initial = await api.request(input, [file])
  assert.equal(initial.result.error, undefined, 'a usage persistence failure cannot discard successful AI output')
  assert.equal(initial.result.partial, false)
  assert.equal(initial.result.feedbacks.length, 20)
  assert.ok(initial.result.feedbacks.every((item) => item.feedback.includes(`PROVIDER_${item.studentId}`)))
  assert.equal(initial.result.usage.used, 1, 'the successful generation remains counted in memory')
  assert.match(initial.result.warning || '', /用量.*同步/)
  assert.equal(api.cache.size, 1)
  const replay = await api.request(input, [file])
  assert.deepEqual(replay.result, initial.result)
  assert.equal(api.calls.length, 7)
  assert.equal(writes, 1)
  assert.deepEqual(Object.values(api.usageState).flatMap(Object.values), [1])
})
