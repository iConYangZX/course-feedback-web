const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { setTimeout: pause } = require('node:timers/promises')

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return server.address().port
}

async function unusedPort() {
  const probe = http.createServer()
  const port = await listen(probe)
  await new Promise((resolve) => probe.close(resolve))
  return port
}

function eventsFrom(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  return {
    cancel: () => reader.cancel(),
    async next() {
      for (;;) {
        const boundary = /\r?\n\r?\n/.exec(buffer)
        if (boundary) {
          const frame = buffer.slice(0, boundary.index)
          buffer = buffer.slice(boundary.index + boundary[0].length)
          const lines = frame.split(/\r?\n/)
          const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
          if (!data) continue
          const event = lines.find((line) => line.startsWith('event:'))?.slice(6).trim() || 'message'
          return { event, data: JSON.parse(data) }
        }
        const { value, done } = await reader.read()
        if (done) throw new Error('Progress stream ended before the expected event')
        buffer += decoder.decode(value, { stream: true })
      }
    }
  }
}

test('real HTTP progress arrives before final completion and reconnects reuse work without charging twice', { timeout: 180000 }, async (t) => {
  const projectDir = path.join(__dirname, '..')
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'feedback-route-progress-'))
  const releaseLastBatch = deferred()
  const lastBatchStarted = deferred()
  const providerCalls = []
  const openStreams = new Set()
  const students = Array.from({ length: 9 }, (_, index) => ({
    id: `s${index + 1}`, name: `合成进度学生${index + 1}`, performance: '表现良好', remark: ''
  }))
  let child
  let childOutput = ''
  let lastBatchFinished = false
  const upstream = http.createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const content = body.messages.find((item) => item.role === 'user').content
      const prompt = typeof content === 'string' ? content : content.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
      const requested = students.filter((student) => new RegExp(`"id"\\s*:\\s*"${student.id}"`).test(prompt))
      providerCalls.push(requested.map((student) => student.id))
      assert.equal(requested.length, 3, 'each actual upstream request must retain a complete batch')
      if (requested.some((student) => student.id === 's7')) {
        lastBatchStarted.resolve()
        await releaseLastBatch.promise
        lastBatchFinished = true
      }
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        feedbacks: requested.map((student) => ({
          studentId: student.id, name: student.name,
          feedback: `${student.name}已理解整体与部分的关系，课堂表现良好。PROVIDER_VALID_${student.id}`
        }))
      }) } }] }))
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: error.message } }))
    }
  })
  t.after(async () => {
    releaseLastBatch.resolve()
    await Promise.allSettled([...openStreams].map((stream) => stream.cancel()))
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGTERM')
      await exited
    }
    upstream.closeAllConnections()
    if (upstream.listening) await new Promise((resolve) => upstream.close(resolve))
    await fs.rm(dataDir, { recursive: true, force: true })
  })
  await Promise.all(Object.entries({
    'usage.json': {}, 'accounts.json': { users: [] },
    'feedback-data.json': { owners: {} }, 'materials.json': { items: [] }
  }).map(([name, value]) => fs.writeFile(path.join(dataDir, name), JSON.stringify(value))))
  const providerPort = await listen(upstream)
  const appPort = await unusedPort()
  child = spawn(process.execPath, ['server.js'], {
    cwd: projectDir,
    env: {
      ...process.env, PORT: String(appPort), DATA_DIR: dataDir, DATABASE_URL: '', PUBLIC_MODE: 'false',
      AI_PROVIDER: 'custom', CUSTOM_API_KEY: 'synthetic-progress-test-key',
      CUSTOM_MODEL: 'synthetic-progress-test-model', CUSTOM_BASE_URL: `http://127.0.0.1:${providerPort}`,
      OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '', DAILY_LIMIT: '10', SESSION_SECRET: 'synthetic-progress-test-session',
      HTTPS_PROXY: '', HTTP_PROXY: '', ALL_PROXY: '', https_proxy: '', http_proxy: '', all_proxy: '',
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', NODE_OPTIONS: '', NODE_USE_ENV_PROXY: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.on('data', (chunk) => { childOutput = (childOutput + chunk).slice(-8000) })
  child.stderr.on('data', (chunk) => { childOutput = (childOutput + chunk).slice(-8000) })
  const baseUrl = `http://127.0.0.1:${appPort}`
  let ready = false
  // Dependencies in a cold desktop workspace can hydrate slowly; this startup
  // allowance is solely for the isolated test process, never AI generation.
  for (let attempt = 0; attempt < 3000; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Test app exited: ${childOutput}`)
    try {
      const response = await globalThis.fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(500) })
      const health = await response.json()
      if (health.ok && health.publicMode === false && health.storage.dataDir === dataDir && !health.hasProxy) {
        ready = true
        break
      }
    } catch {}
    await pause(50)
  }
  assert.equal(ready, true, `Test app failed to start: ${childOutput}`)

  const generate = async (stream = true) => {
    const form = new FormData()
    form.append('payload', JSON.stringify({
      generationRequestId: 'synthetic-progress-shared-request', supportsPartialFeedback: true,
      ...(stream ? { supportsGenerationProgress: true } : {}), students,
      mode: 'class', feedbackScope: 'individual', lessonTitle: '分数的意义', courseNote: '合成进度课件', template: ''
    }))
    form.append('courseware', new Blob(['分数表示整体的一部分。'], { type: 'text/plain' }), 'synthetic-progress.txt')
    return globalThis.fetch(`${baseUrl}/api/generate-feedback`, {
      method: 'POST', body: form, signal: AbortSignal.timeout(12000),
      headers: { 'user-agent': 'feedback-progress-integration-test', ...(stream ? { 'X-Feedback-Stream': 'events' } : {}) }
    })
  }

  const firstResponse = await generate()
  assert.equal(firstResponse.status, 200)
  assert.match(firstResponse.headers.get('content-type'), /text\/event-stream/)
  const first = eventsFrom(firstResponse)
  openStreams.add(first)
  let completedProgress
  for (let count = 0; count < 30; count += 1) {
    const event = await first.next()
    assert.notEqual(event.event, 'error', JSON.stringify(event.data))
    assert.notEqual(event.event, 'result', 'the final result cannot precede the released final AI batch')
    if (event.event === 'progress' && event.data.completedStudents === 6) {
      completedProgress = event.data
      break
    }
  }
  assert.ok(completedProgress, 'the first two completed batches must be visible while the final one is pending')
  await lastBatchStarted.promise
  assert.equal(lastBatchFinished, false)
  assert.equal(completedProgress.totalStudents, 9)
  assert.deepEqual(completedProgress.feedbacks.map((item) => item.studentId).sort(), ['s1', 's2', 's3', 's4', 's5', 's6'])
  assert.ok(completedProgress.feedbacks.every((item) => item.feedback.includes(`PROVIDER_VALID_${item.studentId}`)))
  assert.equal(providerCalls.length, 3)

  await first.cancel()
  openStreams.delete(first)
  const secondResponse = await generate()
  assert.match(secondResponse.headers.get('content-type'), /text\/event-stream/)
  const second = eventsFrom(secondResponse)
  openStreams.add(second)
  const replay = await second.next()
  assert.equal(replay.event, 'progress')
  assert.equal(replay.data.completedStudents, 6)
  assert.deepEqual(replay.data.feedbacks, completedProgress.feedbacks)
  assert.equal(lastBatchFinished, false)
  assert.equal(providerCalls.length, 3, 'reconnecting must not make duplicate upstream AI requests')

  releaseLastBatch.resolve()
  let finalResult
  for (let count = 0; count < 30; count += 1) {
    const event = await second.next()
    assert.notEqual(event.event, 'error', JSON.stringify(event.data))
    if (event.event === 'result') { finalResult = event.data; break }
  }
  assert.ok(finalResult)
  assert.equal(finalResult.error, undefined)
  assert.equal(finalResult.partial, false)
  assert.deepEqual(finalResult.feedbacks.map((item) => item.studentId), students.map((student) => student.id))
  assert.ok(finalResult.feedbacks.every((item) => item.feedback.includes(`PROVIDER_VALID_${item.studentId}`)))
  assert.equal(finalResult.usage.used, 1)
  assert.equal(providerCalls.length, 3)
  await second.cancel()
  openStreams.delete(second)

  // Older pages retain the JSON protocol even when joining an existing task.
  const legacyResponse = await generate(false)
  assert.equal(legacyResponse.headers.get('X-Feedback-Stream'), null)
  const legacyText = await legacyResponse.text()
  assert.equal(legacyText.includes('event:'), false)
  const legacyResult = JSON.parse(legacyText)
  assert.equal(legacyResult.feedbacks.length, 9)
  assert.equal(legacyResult.usage.used, 1)
  assert.equal(providerCalls.length, 3)
  const savedUsage = JSON.parse(await fs.readFile(path.join(dataDir, 'usage.json'), 'utf8'))
  assert.deepEqual(Object.values(savedUsage).flatMap((day) => Object.values(day)), [1])
})
