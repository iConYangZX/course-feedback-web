'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const http = require('node:http')
const { AsyncLocalStorage } = require('node:async_hooks')
const express = require('express')
const multer = require('multer')
const { GenerationProgress } = require('../lib/generation-progress')
const { PersistentResultCache } = require('../lib/persistent-result-cache')
const compactFeedback = require('../lib/compact-feedback')
const feedbackReuse = require('../lib/feedback-reuse')
const { normalizeAIProviderError } = require('../lib/ai-provider-error')

const source = readFileSync(path.join(__dirname, '../server.js'), 'utf8')
const routes = source.slice(source.indexOf("app.post('/api/generate-feedback/:requestId/cancel'"), source.indexOf('\nfunction activeGenerationContext'))
const browserSource = readFileSync(path.join(__dirname, '../public/app.js'), 'utf8')
const defaultTemplate = new Function(`return ${browserSource.match(/const DEFAULT_TEMPLATE = (\[[\s\S]*?\]\.join\('\\n'\))/)[1]}`)()

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

function templateFields(student, prefix = 'PROVIDER') {
  return {
    courseContent: '本节课学习分数与数量关系。', courseKnowledgePoint: '1、分数的意义\n2、数量关系\n3、单位一',
    performanceText: `${student.name}能准确分析数量关系，表现良好。${prefix}_${student.id}`,
    personalizedRemark: student.remark || '', learningSuggestion: '注意识别题目中的单位一。', subject: '数学'
  }
}

function syntheticResponse(payload) {
  return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
    feedbacks: payload.students.map((student) => ({ studentId: student.id, name: student.name, templateFields: templateFields(student) }))
  }) } }] }
}

async function harness(t, options = {}) {
  const directory = options.directory || await fs.mkdtemp(path.join(os.tmpdir(), 'generation-checkpoint-'))
  if (!options.directory) t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const app = express()
  const calls = []
  const warnings = []
  const usageState = options.usageState || {}
  const cache = new Map()
  const cancelled = new Map()
  const uploadAccepted = deferred()
  const store = new PersistentResultCache({ directory, onWarning: (warning) => warnings.push(warning.message) })
  const dependencies = {
    ...require('../lib/courseware-evidence'), ...compactFeedback, ...feedbackReuse,
    app, crypto, GenerationProgress, normalizeAIProviderError,
    upload: multer({ storage: multer.memoryStorage() }),
    console: { error() {}, warn(message) { warnings.push(message) } },
    requireAccessMiddleware: (req, res, next) => {
      req.accessSession = { accountId: req.headers['x-test-account'] || 'checkpoint-owner', role: 'user', dailyLimit: 10 }
      if (req.path === '/api/generate-feedback') uploadAccepted.resolve()
      next()
    },
    getAIConfig: () => ({ provider: 'custom', apiKey: 'synthetic-test-only', model: 'synthetic-checkpoint-model' }),
    usageState, DAILY_LIMIT: 10, writeUsageState: async () => {},
    generationRequestCache: cache, cancelledGenerationRequests: cancelled,
    generationContext: new AsyncLocalStorage(), generationCheckpointStore: store,
    studentFeedbackStore: undefined, coursewareFactsStore: undefined,
    FEEDBACK_BATCH_SIZE: 3, FEEDBACK_BATCH_CONCURRENCY: 3,
    GENERATION_REQUEST_CACHE_TTL_MS: 900000, GENERATION_REQUEST_CACHE_MAX_ENTRIES: 100,
    JSON_HEARTBEAT_INTERVAL_MS: 12000, JSON_HEARTBEAT_CHUNK_SIZE: 32, JSON_HEARTBEAT_INITIAL_CHUNK_SIZE: 64,
    requestAI: async (payload, courseware) => {
      calls.push({ ids: payload.students.map((student) => student.id), text: courseware?.extractedText })
      return syntheticResponse(payload)
    },
    waitForRetry: async () => {},
    ...options.overrides
  }
  const declarations = [...source.matchAll(/^((?:async )?function (\w+)\([^\n]*\) \{[\s\S]*?^\})/gm)]
    .filter((match) => !Object.hasOwn(dependencies, match[2])).map((match) => match[1]).join('\n')
  const helpers = new Function(...Object.keys(dependencies), `${declarations}\n${routes}\nreturn { getGenerationRequestCacheKey, getGenerationRequestFingerprint, queueGenerationCheckpoint }`)(...Object.values(dependencies))
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  const endpoint = `http://127.0.0.1:${server.address().port}`
  const request = (payload, account = '') => {
    const form = new FormData()
    form.append('payload', JSON.stringify(payload))
    return fetch(`${endpoint}/api/generate-feedback`, {
      method: 'POST', body: form, headers: account ? { 'x-test-account': account } : undefined
    }).then(async (response) => ({ status: response.status, result: JSON.parse(await response.text()) }))
  }
  const cancel = (requestId, account = '') => fetch(`${endpoint}/api/generate-feedback/${encodeURIComponent(requestId)}/cancel`, {
    method: 'POST', headers: account ? { 'x-test-account': account } : undefined
  }).then(async (response) => ({ status: response.status, result: await response.json() }))
  const beginUpload = (payload, account = '') => {
    const boundary = 'synthetic-checkpoint-multipart-boundary'
    let upload
    const response = new Promise((resolve, reject) => {
      upload = http.request(`${endpoint}/api/generate-feedback`, {
        method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, ...(account ? { 'x-test-account': account } : {}) }
      }, (result) => {
        let text = ''
        result.setEncoding('utf8')
        result.on('data', (chunk) => { text += chunk })
        result.on('end', () => {
          try { resolve({ status: result.statusCode, result: JSON.parse(text) }) } catch (error) { reject(error) }
        })
        result.on('error', reject)
      })
      upload.on('error', reject)
      upload.write(`--${boundary}\r\nContent-Disposition: form-data; name="payload"\r\n\r\n${JSON.stringify(payload)}\r\n`)
    })
    return { response, finish: () => upload.end(`--${boundary}--\r\n`) }
  }
  return { request, cancel, beginUpload, uploadAccepted, calls, warnings, usageState, cache, cancelled, store, directory, ...helpers }
}

function payload(count, id) {
  return {
    generationRequestId: id, supportsPartialFeedback: true,
    mode: 'class', feedbackScope: 'individual', feedbackFormat: 'image', template: defaultTemplate,
    lessonTitle: '分数与数量关系', courseNote: '合成课件说明',
    students: Array.from({ length: count }, (_, index) => ({ id: `s${index + 1}`, name: `合成保存学生${index + 1}`, performance: '表现良好' }))
  }
}

function keyFor(api, input, owner = 'checkpoint-owner') {
  return api.getGenerationRequestCacheKey({ accountId: owner }, input)
}

test('a complete durable result replays after memory reset and process restart with no AI or duplicate usage', async (t) => {
  let writes = 0
  const api = await harness(t, { overrides: { writeUsageState: async () => { writes += 1 } } })
  const input = payload(7, 'durable-complete')
  const first = await api.request(input)
  assert.equal(first.result.error, undefined)
  assert.equal(first.result.feedbacks.length, 7)
  assert.equal(first.result.usage.used, 1)
  assert.equal(api.calls.length, 3)
  assert.equal(writes, 1)
  const journal = await api.store.get(keyFor(api, input))
  assert.equal(journal.state, 'complete')
  assert.deepEqual(journal.result, first.result)
  assert.deepEqual(api.warnings, [])

  api.cache.clear()
  const replay = await api.request(input)
  assert.deepEqual(replay.result, first.result)
  assert.equal(api.calls.length, 3)
  assert.equal(writes, 1)

  const restarted = await harness(t, { directory: api.directory, usageState: api.usageState, overrides: {
    requestAI: async () => { throw new Error('durable replay must not call a provider') },
    writeUsageState: async () => { throw new Error('durable replay must not increment usage') }
  } })
  assert.deepEqual((await restarted.request(input)).result, first.result)
  assert.deepEqual(Object.values(api.usageState).flatMap(Object.values), [1])
})

test('a different fingerprint gets HTTP 409 after memory reset without overwriting the saved journal', async (t) => {
  const api = await harness(t)
  const input = payload(3, 'durable-conflict')
  const first = await api.request(input)
  assert.equal(first.result.feedbacks.length, 3)
  const key = keyFor(api, input)
  const before = await api.store.get(key)
  assert.equal(before.state, 'complete')
  api.cache.clear()
  const changed = await api.request({ ...input, courseNote: '改变后的课堂说明' })
  assert.equal(changed.status, 409)
  assert.match(changed.result.error || '', /请求.*内容|内容.*请求/)
  assert.equal(changed.result.feedbacks, undefined)
  assert.deepEqual(await api.store.get(key), before)
  assert.equal(api.calls.length, 1)
  assert.deepEqual((await api.request(input)).result, first.result)
  assert.deepEqual(Object.values(api.usageState).flatMap(Object.values), [1])
})

test('an interrupted journal resumes only missing students and preserves saved individual feedback', async (t) => {
  const api = await harness(t)
  const input = payload(7, 'interrupted-resume')
  const saved = input.students.slice(0, 2).map((student) => ({
    studentId: student.id, name: student.name,
    feedback: `${student.name}已经完成的反馈。SAVED_${student.id}`,
    templateFields: templateFields(student, 'SAVED')
  }))
  await api.store.set(keyFor(api, input), {
    state: 'interrupted', fingerprint: api.getGenerationRequestFingerprint(input), updatedAt: Date.now(), feedbacks: saved
  })
  const resumed = await api.request(input)
  assert.equal(resumed.result.error, undefined)
  assert.equal(resumed.result.partial, false)
  assert.equal(resumed.result.feedbacks.length, 7)
  assert.deepEqual(api.calls.flatMap((call) => call.ids).sort(), ['s3', 's4', 's5', 's6', 's7'])
  assert.equal(api.calls.length, 2)
  for (const studentId of ['s1', 's2']) {
    assert.match(resumed.result.feedbacks.find((item) => item.studentId === studentId).feedback, new RegExp(`SAVED_${studentId}`))
  }
  assert.equal(resumed.result.savings.reusedStudents, 2)
  assert.equal(resumed.result.savings.generatedStudents, 5)
  assert.equal(resumed.result.usage.used, 1)
  const completed = await api.store.get(keyFor(api, input))
  assert.equal(completed.state, 'complete')
  assert.equal(completed.feedbacks.length, 7)
})

test('a partial result saves a resumable journal without an undefined result field', async (t) => {
  const api = await harness(t, { overrides: {
    requestAI: async (input) => {
      if (input.students.some((student) => student.id === 's4')) {
        throw Object.assign(new Error('synthetic non-retryable failure'), { nonRetryable: true })
      }
      return syntheticResponse(input)
    }
  } })
  const input = payload(6, 'durable-partial')
  const partial = await api.request(input)
  assert.equal(partial.result.partial, true)
  assert.equal(partial.result.feedbacks.length, 3)
  const checkpoint = await api.store.get(keyFor(api, input))
  assert.equal(checkpoint.state, 'partial')
  assert.equal(checkpoint.feedbacks.length, 3)
  assert.equal(Object.hasOwn(checkpoint, 'result'), false)
  assert.deepEqual(api.warnings, [])
  assert.deepEqual(api.usageState, {})

  const restarted = await harness(t, { directory: api.directory })
  const complete = await restarted.request(input)
  assert.equal(complete.result.partial, false)
  assert.equal(complete.result.feedbacks.length, 6)
  assert.deepEqual(restarted.calls.map((call) => call.ids), [['s4', 's5', 's6']])
})

test('cancelling another owner’s matching request id leaves the active owner generation untouched', async (t) => {
  const enteredRead = deferred()
  const releaseRead = deferred()
  const api = await harness(t, { overrides: {
    getStoredMaterialFile: async () => {
      enteredRead.resolve()
      await releaseRead.promise
      return { originalname: 'synthetic-lesson.txt', mimetype: 'text/plain', buffer: Buffer.from('分数与数量关系的合成教材。') }
    }
  } })
  t.after(() => releaseRead.resolve())
  const input = { ...payload(3, 'same-id-across-owners'), materialId: 'synthetic-material' }
  const pending = api.request(input, 'owner-a')
  await enteredRead.promise
  assert.equal((await api.cancel(input.generationRequestId, 'owner-b')).result.cancelled, true)
  assert.equal(api.cache.get(keyFor(api, input, 'owner-a')).controller.signal.aborted, false)
  assert.equal(api.cancelled.has(keyFor(api, input, 'owner-a')), false)
  assert.equal(api.cancelled.has(keyFor(api, input, 'owner-b')), true)
  releaseRead.resolve()
  const result = await pending
  assert.equal(result.result.feedbacks.length, 3)
  assert.equal(api.calls.length, 1)
  assert.deepEqual((await api.cancel(input.generationRequestId, 'owner-a')).result, { cancelled: true, alreadyStopped: true })
  const stoppedOther = await api.request(input, 'owner-b')
  assert.equal(stoppedOther.result.cancelled, true)
  assert.equal(api.calls.length, 1)
})

test('cancelling the owner while material loads aborts before any provider work or usage charge', async (t) => {
  const enteredRead = deferred()
  const releaseRead = deferred()
  const api = await harness(t, { overrides: {
    getStoredMaterialFile: async () => {
      enteredRead.resolve()
      await releaseRead.promise
      return { originalname: 'synthetic-lesson.txt', mimetype: 'text/plain', buffer: Buffer.from('合成教材文本。') }
    }
  } })
  t.after(() => releaseRead.resolve())
  const input = { ...payload(3, 'cancel-during-read'), materialId: 'synthetic-material' }
  const pending = api.request(input)
  await enteredRead.promise
  assert.equal((await api.cancel(input.generationRequestId)).result.cancelled, true)
  assert.equal(api.cache.get(keyFor(api, input)).controller.signal.aborted, true)
  releaseRead.resolve()
  const stopped = await pending
  assert.equal(stopped.result.cancelled, true)
  assert.equal(api.calls.length, 0)
  assert.deepEqual(api.usageState, {})
  assert.equal((await api.store.get(keyFor(api, input))).state, 'cancelled')
})

test('cancelling active generation stops pending batches while retaining completed feedback on disk', async (t) => {
  const generationContext = new AsyncLocalStorage()
  const enteredSecondBatch = deferred()
  const providerCalls = []
  let upstreamSignal
  const api = await harness(t, { overrides: {
    generationContext, FEEDBACK_BATCH_CONCURRENCY: 1,
    requestAI: async (input) => {
      providerCalls.push(input.students.map((student) => student.id))
      if (providerCalls.length === 1) return syntheticResponse(input)
      upstreamSignal = generationContext.getStore().signal
      enteredSecondBatch.resolve()
      return new Promise((resolve, reject) => {
        if (upstreamSignal.aborted) reject(upstreamSignal.reason)
        else upstreamSignal.addEventListener('abort', () => reject(upstreamSignal.reason), { once: true })
      })
    }
  } })
  const input = payload(7, 'cancel-after-completed-batch')
  const pending = api.request(input)
  await enteredSecondBatch.promise
  assert.equal((await api.cancel(input.generationRequestId)).result.cancelled, true)
  const stopped = await pending
  assert.equal(upstreamSignal.aborted, true)
  assert.equal(stopped.result.cancelled, true)
  assert.equal(stopped.result.partial, true)
  assert.deepEqual(stopped.result.feedbacks.map((item) => item.studentId), ['s1', 's2', 's3'])
  assert.deepEqual(providerCalls, [['s1', 's2', 's3'], ['s4', 's5', 's6']])
  assert.deepEqual(api.usageState, {})
  const checkpoint = await api.store.get(keyFor(api, input))
  assert.equal(checkpoint.state, 'cancelled')
  assert.deepEqual(checkpoint.feedbacks.map((item) => item.studentId), ['s1', 's2', 's3'])
  assert.deepEqual(api.warnings, [])
})

test('a cancel tombstone arriving before multipart upload completes prevents later generation', async (t) => {
  const api = await harness(t)
  const input = payload(3, 'cancel-during-upload')
  const upload = api.beginUpload(input)
  await api.uploadAccepted.promise
  assert.equal(api.cache.size, 0, 'the route has not parsed the unfinished upload yet')
  const cancelled = await api.cancel(input.generationRequestId)
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.result.cancelled, true)
  assert.equal(api.cancelled.has(keyFor(api, input)), true)
  upload.finish()
  const stopped = await upload.response
  assert.equal(stopped.result.cancelled, true)
  assert.equal(api.calls.length, 0)
  assert.deepEqual(api.usageState, {})
})
