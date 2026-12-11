const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8')

function element() {
  const classes = new Set()
  return { textContent: '', innerHTML: '', dataset: {}, disabled: false, setAttribute() {},
    classList: { toggle(name, enabled) { enabled ? classes.add(name) : classes.delete(name) },
      add(name) { classes.add(name) }, remove(name) { classes.delete(name) }, contains(name) { return classes.has(name) } } }
}
function harness() {
  let id = 0
  const intervals = new Map()
  const timeouts = new Map()
  const context = vm.createContext({
    document: { addEventListener() {}, querySelector: () => ({ scrollIntoView() {} }) },
    window: { crypto: { randomUUID: () => `request-${++id}` } },
    FormData, Blob, File, TypeError, TextDecoder, console,
    setTimeout: (callback, delay) => { const key = ++id; timeouts.set(key, { callback, delay }); return key },
    clearTimeout: (key) => timeouts.delete(key),
    setInterval: (callback) => { const key = ++id; intervals.set(key, callback); return key },
    clearInterval: (key) => intervals.delete(key)
  })
  vm.runInContext(source, context)
  const { state, els } = vm.runInContext('({ state, els })', context)
  for (const key of ['generateBtn', 'generationStatus', 'partialFeedbackNotice', 'retryIncompleteBtn', 'copyAllBtn', 'resultNote', 'resultList', 'teachingApplyBar', 'applyTeachingDataBtn']) els[key] = element()
  els.feedbackFormatSelect = { value: 'text' }
  els.generationInstructionInput = { value: '保留原要求' }
  const payload = { mode: 'class', classId: 'c1', lessonTitle: '合成分数课程', feedbackScope: 'individual',
    students: [1, 2, 3].map((n) => ({ id: `s${n}`, name: `合成学生${n}` })) }
  context.buildGeneratePayload = () => structuredClone(payload)
  context.getSelectedCoursewareFiles = () => []
  context.showToast = () => {}
  return { context, state, els, payload, intervals, timeouts,
    reconnect() { const pending = [...timeouts.values()]; timeouts.clear(); pending.forEach(({ callback }) => callback()) } }
}
const feedback = (id, text = `真实反馈${id}`) => ({ studentId: `s${id}`, name: `合成学生${id}`, feedback: text })
const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
function streamResponse() {
  let controller
  let cancelled = false
  const stream = new ReadableStream({ start(value) { controller = value }, cancel() { cancelled = true } })
  return { response: new Response(stream, { headers: { 'content-type': 'text/event-stream', 'X-Feedback-Stream': 'events' } }),
    send(event, data) { controller.enqueue(new TextEncoder().encode(frame(event, data))) },
    bytes(bytes) { controller.enqueue(bytes) }, end() { controller.close() }, cancelled: () => cancelled }
}
async function flush() { for (let i = 0; i < 40; i += 1) await Promise.resolve() }

// These use the actual request reader and UI orchestration, never a network/provider.
test('explicit stream negotiation preserves old whitespace JSON responses', async () => {
  const h = harness()
  const old = new Response('\n \n {"feedbacks":[{"feedback":"旧版结果"}]}', { headers: { 'content-type': 'text/event-stream' } })
  const data = await h.context.readGenerateResponse(old, () => assert.fail('legacy JSON has no events'))
  assert.equal(data.feedbacks[0].feedback, '旧版结果')
})

test('SSE accepts fragmented UTF-8, comments, CRLF, and multiline data, resolving and cancelling at final event', async () => {
  const h = harness()
  const stream = streamResponse()
  const observed = []
  const pending = h.context.readGenerateResponse(stream.response, (data) => observed.push(data))
  const text = ': heartbeat\r\n\r\nevent: progress\r\ndata: {"phase":"courseware",\r\ndata: "message":"课件分析中","summaryCompleted":1,"summaryTotal":6}\r\n\r\n'
  for (const byte of new TextEncoder().encode(text)) stream.bytes(new Uint8Array([byte]))
  await flush()
  stream.send('result', { feedbacks: [feedback(1)] })
  const result = await pending
  assert.equal(observed.length, 1)
  assert.equal(observed[0].message, '课件分析中')
  assert.equal(result.feedbacks[0].feedback, '真实反馈1')
  assert.equal(stream.cancelled(), true)
})

test('live feedback is copyable with true progress while duplicate generation, retries, and teaching apply stay closed', async () => {
  const h = harness()
  const stream = streamResponse()
  let calls = 0
  h.context.fetch = async (url, options) => {
    calls += 1
    assert.equal(JSON.parse(options.body.get('payload')).supportsGenerationProgress, true)
    return stream.response
  }
  const pending = h.context.generateFeedback()
  await flush()
  stream.send('progress', { phase: 'courseware', summaryCompleted: 2, summaryTotal: 6, feedbacks: [] })
  await flush()
  assert.match(h.els.generationStatus.textContent, /课件已完成 2 \/ 6 段.*反馈已完成 0 \/ 3/)
  stream.send('progress', { phase: 'feedback', completedStudents: 99, totalStudents: 99, feedbacks: [feedback(1), { studentId: 'unknown', name: '合成学生2', feedback: '禁止伪造' }] })
  await flush()
  assert.match(h.els.resultNote.textContent, /已完成 1 \/ 3.*正在生成/)
  assert.match(h.els.resultList.innerHTML, /真实反馈1/)
  assert.doesNotMatch(h.els.resultList.innerHTML, /禁止伪造|真实反馈2/)
  assert.equal(h.els.copyAllBtn.disabled, false)
  assert.equal(h.els.generateBtn.disabled, true)
  assert.equal(h.els.retryIncompleteBtn.classList.contains('hidden'), true)
  assert.equal(h.els.teachingApplyBar.classList.contains('hidden'), true)
  assert.equal(h.state.partialGeneration, null)
  assert.equal(h.state.pendingTeachingApplication, null)
  await h.context.generateFeedback()
  await h.context.retryIncompleteFeedbacks()
  assert.equal(calls, 1)
  stream.send('result', { feedbacks: [feedback(1), feedback(2), feedback(3)] })
  await pending
  assert.equal(h.state.feedbacks.length, 3)
  assert.equal(h.state.activeGeneration, null)
  assert.equal(h.els.generateBtn.disabled, false)
  assert.equal(h.els.teachingApplyBar.classList.contains('hidden'), false)
  assert.equal(h.intervals.size, 0)
})

test('broken SSE reconnects with the identical request and retains successes across cumulative replay', async () => {
  const h = harness()
  const first = streamResponse()
  const second = streamResponse()
  const bodies = []
  h.context.fetch = async (url, options) => { bodies.push(options.body); return bodies.length === 1 ? first.response : second.response }
  const pending = h.context.generateFeedback()
  await flush()
  first.send('progress', { phase: 'feedback', feedbacks: [feedback(1)] })
  first.end()
  await flush()
  assert.equal(h.state.feedbacks.length, 1)
  assert.equal(h.state.generating, true)
  assert.equal(h.els.retryIncompleteBtn.classList.contains('hidden'), true)
  assert.equal(h.timeouts.size, 1)
  assert.equal([...h.timeouts.values()][0].delay, 1200)
  h.reconnect()
  await flush()
  assert.equal(bodies[0], bodies[1])
  assert.equal(h.state.feedbacks[0].feedback, '真实反馈1')
  second.send('progress', { phase: 'feedback', feedbacks: [feedback(1, '不能覆盖'), feedback(2)] })
  await flush()
  assert.match(h.els.resultNote.textContent, /已完成 2 \/ 3/)
  second.send('result', { feedbacks: [feedback(1), feedback(2), feedback(3)] })
  await pending
  assert.deepEqual(Array.from(h.state.feedbacks, (item) => item.studentId), ['s1', 's2', 's3'])
  assert.equal(h.state.feedbacks[0].feedback, '真实反馈1')
  assert.equal(h.intervals.size, 0)
})

for (const final of ['error', 'invalid-result']) {
  test(`${final} after progress keeps successful feedback and offers only missing students for retry`, async () => {
    const h = harness()
    const stream = streamResponse()
    h.context.fetch = async () => stream.response
    const pending = h.context.generateFeedback()
    await flush()
    stream.send('progress', { phase: 'feedback', feedbacks: [feedback(1)] })
    if (final === 'error') stream.send('error', { error: '上游连接中断' })
    else stream.send('result', { feedbacks: [] })
    await pending
    assert.equal(h.state.feedbacks[0].feedback, '真实反馈1')
    assert.equal(h.els.retryIncompleteBtn.classList.contains('hidden'), false)
    assert.equal(h.els.retryIncompleteBtn.disabled, false)
    assert.deepEqual(Array.from(h.state.partialGeneration.failedStudents, (item) => item.studentId), ['s2', 's3'])
    assert.equal(h.els.generationInstructionInput.value, '保留原要求')
    assert.equal(h.state.pendingTeachingApplication, null)
    assert.equal(h.intervals.size, 0)

    const retry = streamResponse()
    h.context.fetch = async (url, options) => {
      assert.deepEqual(JSON.parse(options.body.get('payload')).students.map((item) => item.id), ['s2', 's3'])
      return retry.response
    }
    const retryPending = h.context.retryIncompleteFeedbacks()
    await flush()
    retry.send('progress', { phase: 'feedback', completedStudents: 1, totalStudents: 2, feedbacks: [feedback(2)] })
    await flush()
    assert.match(h.els.resultNote.textContent, /已完成 2 \/ 3/)
    assert.equal(h.els.retryIncompleteBtn.classList.contains('hidden'), true)
    retry.send('result', { feedbacks: [feedback(2), feedback(3)] })
    await retryPending
    assert.equal(h.state.feedbacks.length, 3)
    assert.equal(h.state.feedbacks[0].feedback, '真实反馈1')
    assert.equal(h.state.partialGeneration, null)
    assert.equal(h.state.pendingTeachingApplication.feedbacks.length, 3)
  })
}

test('progress from a discarded context cannot repopulate another class', () => {
  const h = harness()
  h.context.setGenerating(true)
  const previous = h.context.beginGenerationProgress(h.payload, h.payload, new FormData())
  const nextPayload = { ...h.payload, students: [{ id: 'different', name: '另一个班学生' }] }
  h.context.beginGenerationProgress(nextPayload, nextPayload, new FormData())
  h.context.applyGenerationProgress({ feedbacks: [feedback(1)] }, previous)
  assert.equal(h.state.feedbacks.length, 0)
  h.context.setGenerating(false)
})

test('a discarded course or account context cannot resend its old payload during automatic reconnect', async () => {
  const h = harness()
  let calls = 0
  let cancellations = 0
  h.context.fetch = async (url) => {
    if (url.endsWith('/cancel')) { cancellations += 1; return new Response('{"cancelled":true}') }
    calls += 1
    throw new TypeError('Failed to fetch')
  }
  const pending = h.context.generateFeedback()
  await flush()
  assert.equal(h.timeouts.size, 1)
  h.context.handleClassLectureChange()
  h.reconnect()
  await pending
  assert.equal(calls, 1)
  assert.equal(cancellations, 1)
  assert.equal(h.state.activeGeneration, null)
  assert.equal(h.state.feedbacks.length, 0)
  assert.equal(h.state.generating, false)
  assert.equal(h.intervals.size, 0)
})
