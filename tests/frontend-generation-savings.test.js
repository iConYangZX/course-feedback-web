const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8')
function element(value = '') {
  const classes = new Set()
  return { value, textContent: '', innerHTML: '', dataset: {}, disabled: false, setAttribute() {},
    classList: { toggle(name, enabled) { enabled ? classes.add(name) : classes.delete(name) },
      add(name) { classes.add(name) }, remove(name) { classes.delete(name) }, contains(name) { return classes.has(name) } } }
}

// This mock uses structured cloning like IndexedDB, including Blob persistence. It never opens a browser.
function indexedDatabase() {
  const records = new Map()
  const settings = { failWrites: false }
  return { records, settings, open() {
    const request = {}
    queueMicrotask(() => {
      request.result = {
        objectStoreNames: { contains: () => true }, close() {},
        transaction() {
          const transaction = { objectStore() { return {
            get(key) { const operation = { result: records.has(key) ? structuredClone(records.get(key)) : undefined }
              queueMicrotask(() => transaction.oncomplete()); return operation },
            put(value) {
              const operation = {}
              queueMicrotask(() => {
                if (settings.failWrites) { transaction.error = new Error('QuotaExceededError'); transaction.onabort(); return }
                records.set(value.accountKey, structuredClone(value))
                transaction.oncomplete()
              })
              return operation
            }
          } } }
          return transaction
        }
      }
      request.onsuccess()
    })
    return request
  } }
}

function harness(database = indexedDatabase()) {
  let nextId = 0
  const intervals = new Map()
  const timeouts = new Map()
  const context = vm.createContext({
    document: { addEventListener() {}, querySelector: () => ({ scrollIntoView() {} }) },
    window: { indexedDB: database, crypto: { randomUUID: () => `request-${++nextId}` } },
    FormData, File, Blob, TypeError, AbortController, TextDecoder, console,
    setTimeout(callback, delay) { const id = ++nextId; timeouts.set(id, { callback, delay }); return id },
    clearTimeout: (id) => timeouts.delete(id),
    setInterval(callback) { const id = ++nextId; intervals.set(id, callback); return id },
    clearInterval: (id) => intervals.delete(id),
    fetch: () => assert.fail('Tests must explicitly mock every request')
  })
  vm.runInContext(source, context)
  const { state, els } = vm.runInContext('({ state, els })', context)
  for (const key of ['generateBtn', 'stopGenerationBtn', 'updateChangedStudentsBtn', 'restoreGenerationBtn', 'generationRecoveryBar', 'generationRecoveryLabel', 'generationSnapshotNotice', 'generationSavings', 'generationStatus', 'partialFeedbackNotice', 'retryIncompleteBtn', 'copyAllBtn', 'resultNote', 'resultList', 'teachingApplyBar', 'applyTeachingDataBtn']) els[key] = element()
  els.feedbackFormatSelect = element('text')
  els.generationInstructionInput = element('每人 300 字，结合本人表现')
  els.lessonTitleInput = element('当前新课程')
  state.access.user = { id: 'teacher-a' }
  const payload = { mode: 'class', classId: 'c1', className: '合成班级', lessonTitle: '原课程', lessonDate: '2026-10-20',
    feedbackScope: 'individual', template: '原模板', generationInstruction: els.generationInstructionInput.value,
    students: [1, 2, 3].map((id) => ({ id: `s${id}`, name: `合成学生${id}`, remark: `本人备注${id}` })) }
  context.buildGeneratePayload = () => structuredClone(payload)
  context.getSelectedCoursewareFiles = () => []
  context.showToast = () => {}
  return { context, state, els, payload, database, intervals, timeouts,
    async saved() { await vm.runInContext('generationSnapshotWriteQueue', context) } }
}
const feedback = (id) => ({ studentId: `s${id}`, name: `合成学生${id}`, feedback: `学生 ${id} 的独立反馈` })
const response = (data) => ({ response: { ok: true, status: 200 }, data })
async function flush() { for (let count = 0; count < 50; count += 1) await Promise.resolve() }

test('reload restores completed feedback explicitly, keeps current inputs, and retries missing students with the original blobs and payload', async () => {
  const first = harness()
  const file = new File(['original PDF bytes'], 'original.pdf', { type: 'application/pdf' })
  first.context.getSelectedCoursewareFiles = () => [file]
  first.context.appendPdfPreviewData = async (formData, file, payload) => {
    payload.coursewareMeta = [{ fileIndex: 0, selectedPdfPages: [2], clientPdfText: '原课件文字' }]
    formData.append('pdfPageImage', new Blob(['original image'], { type: 'image/jpeg' }), 'courseware-0-page-2.jpg')
  }
  first.context.requestFeedbackGeneration = async () => response({ feedbacks: [feedback(1)], partial: true })
  await first.context.generateFeedback()
  await first.saved()
  const saved = first.database.records.get('access:teacher-a')
  assert.equal(saved.status, 'partial')
  assert.ok(saved.requestId)
  assert.equal(saved.feedbacks[0].feedback, feedback(1).feedback)

  const reload = harness(first.database)
  reload.els.generationInstructionInput.value = '新要求，不能被恢复覆盖'
  await reload.context.refreshGenerationRecovery()
  assert.equal(reload.state.feedbacks.length, 0)
  assert.equal(reload.els.generationRecoveryBar.classList.contains('hidden'), false)
  assert.match(reload.els.generationRecoveryLabel.textContent, /原课程.*2026-10-20.*1 \/ 3/)
  reload.context.restoreLastGeneration()
  assert.equal(reload.state.feedbacks.length, 1)
  assert.equal(reload.state.pendingTeachingApplication, null)
  assert.equal(reload.state.lastGenerationRequestId, saved.requestId)
  assert.equal(reload.els.lessonTitleInput.value, '当前新课程')
  assert.equal(reload.els.generationInstructionInput.value, '新要求，不能被恢复覆盖')
  assert.match(reload.els.generateBtn.textContent, /仅重试上次未完成/)
  assert.match(reload.els.partialFeedbackNotice.textContent, /补试将使用“原课程 · 2026-10-20”的课件和录入/)
  reload.context.getSelectedCoursewareFiles = () => assert.fail('Restore retry must not use current uploads')
  reload.context.requestFeedbackGeneration = async (formData) => {
    const payload = JSON.parse(formData.get('payload'))
    assert.deepEqual(payload.students.map((student) => student.id), ['s2', 's3'])
    assert.equal(payload.students[0].remark, '本人备注2')
    assert.equal(payload.template, '原模板')
    assert.equal(payload.generationInstruction, '每人 300 字，结合本人表现')
    assert.equal(payload.lessonTitle, '原课程')
    assert.equal(formData.get('courseware').name, 'original.pdf')
    assert.equal(await formData.get('courseware').text(), 'original PDF bytes')
    assert.equal(formData.get('pdfPageImage').name, 'courseware-0-page-2.jpg')
    return response({ feedbacks: [feedback(2), feedback(3)] })
  }
  await reload.context.retryIncompleteFeedbacks()
  await reload.saved()
  assert.equal(reload.state.feedbacks.length, 3)
  assert.equal(reload.state.feedbacks[0].feedback, feedback(1).feedback)
  assert.equal(reload.els.generationInstructionInput.value, '新要求，不能被恢复覆盖')
})

test('saved feedback and visible report content never cross authenticated account boundaries', async () => {
  const h = harness()
  h.context.requestFeedbackGeneration = async () => response({ feedbacks: [feedback(1), feedback(2), feedback(3)] })
  await h.context.generateFeedback()
  await h.saved()
  h.state.access.user = { id: 'teacher-b' }
  await h.context.refreshGenerationRecovery()
  assert.equal(h.state.feedbacks.length, 0)
  assert.equal(h.state.lastGeneratedPayload, null)
  assert.equal(h.state.generationRecovery, null)
  assert.equal(h.els.generationStatus.textContent, '')
  assert.doesNotMatch(h.els.resultList.innerHTML, /独立反馈/)
  h.state.access.user = { id: 'teacher-a' }
  await h.context.refreshGenerationRecovery()
  assert.equal(h.state.feedbacks.length, 0)
  assert.equal(h.state.generationRecovery.accountKey, 'access:teacher-a')
  h.state.access.authenticated = false
  h.context.restoreLastGeneration()
  assert.equal(h.state.feedbacks.length, 0)
})

test('personal snapshots require a known connected account and isolate a later account', async () => {
  const h = harness()
  h.state.personalMode = true
  h.state.chatgpt = { connected: true, needsSignIn: false, accountId: 'account-a', email: 'teacher@example.test' }
  assert.equal(h.context.getGenerationAccountKey(), 'personal:account-a')
  const payload = structuredClone(h.payload)
  const context = h.context.beginGenerationProgress(payload, payload, new FormData())
  context.feedbacks = [feedback(1)]
  await h.context.persistGenerationSnapshot(context, 'partial')
  h.state.activeGeneration = null
  h.state.chatgpt.accountId = 'account-b'
  await h.context.refreshGenerationRecovery()
  assert.equal(h.state.generationRecovery, null)
  assert.equal(h.state.feedbacks.length, 0)
  h.state.chatgpt.connected = false
  assert.equal(h.context.getGenerationAccountKey(), '')
})

for (const failure of ['unavailable', 'quota']) {
  test(`${failure} storage leaves generation, completed reports, and copies available`, async () => {
    const database = failure === 'unavailable' ? null : indexedDatabase()
    if (database) database.settings.failWrites = true
    const h = harness(database)
    h.context.requestFeedbackGeneration = async () => response({ feedbacks: [feedback(1), feedback(2), feedback(3)] })
    await h.context.generateFeedback()
    await h.saved()
    assert.equal(h.state.feedbacks.length, 3)
    assert.equal(h.els.copyAllBtn.disabled, false)
    assert.equal(h.els.generationStatus.dataset.state, 'success')
    assert.match(h.els.generationSnapshotNotice.textContent, /刷新前请复制或导出/)
  })
}

test('early stop has a request ID and preserves full original inputs without starting any server request', async () => {
  const h = harness()
  const file = new File(['original source'], 'lesson.pdf', { type: 'application/pdf' })
  h.context.getSelectedCoursewareFiles = () => [file]
  let releasePdf
  h.context.appendPdfPreviewData = () => new Promise((resolve) => { releasePdf = resolve })
  h.context.requestFeedbackGeneration = () => assert.fail('Early stop must not generate')
  const pending = h.context.generateFeedback()
  assert.ok(h.state.activeGeneration.requestId)
  assert.equal(h.state.activeGeneration.requestStarted, false)
  await h.context.stopFeedbackGeneration()
  assert.equal(h.state.generating, false)
  assert.equal(h.state.partialGeneration.cancelled, true)
  assert.equal(h.state.partialGeneration.failedStudents.length, 3)
  assert.equal(h.els.generationStatus.dataset.state, 'cancelled')
  assert.equal(h.els.retryIncompleteBtn.classList.contains('hidden'), false)
  releasePdf()
  await pending
  await h.saved()
  const snapshot = h.database.records.get('access:teacher-a')
  assert.equal(snapshot.status, 'cancelled')
  assert.equal(await snapshot.entries.find((entry) => entry.name === 'courseware').value.text(), 'original source')
  assert.equal(snapshot.payload.students[1].remark, '本人备注2')
})

test('active stop aborts streaming, calls same-origin cancel once and preserves completed feedback without reconnecting', async () => {
  const h = harness()
  let streamController
  let signal
  const requests = []
  h.context.fetch = async (url, options) => {
    requests.push({ url, options })
    if (url.endsWith('/cancel')) return new Response('{"cancelled":true}', { headers: { 'Content-Type': 'application/json' } })
    signal = options.signal
    const stream = new ReadableStream({ start(controller) { streamController = controller } })
    signal.addEventListener('abort', () => streamController.error(new DOMException('Aborted', 'AbortError')), { once: true })
    return new Response(stream, { headers: { 'X-Feedback-Stream': 'events' } })
  }
  const pending = h.context.generateFeedback()
  await flush()
  const requestId = h.state.activeGeneration.requestId
  streamController.enqueue(new TextEncoder().encode(`event: progress\ndata: ${JSON.stringify({ feedbacks: [feedback(1)] })}\n\n`))
  await flush()
  await h.context.stopFeedbackGeneration()
  await pending
  await h.saved()
  assert.equal(signal.aborted, true)
  assert.equal(requests.length, 2)
  assert.equal(requests[1].url, `/api/generate-feedback/${requestId}/cancel`)
  assert.equal(requests[1].options.credentials, 'same-origin')
  assert.equal(requests[1].options.method, 'POST')
  assert.equal(h.state.feedbacks[0].feedback, feedback(1).feedback)
  assert.deepEqual(Array.from(h.state.partialGeneration.failedStudents, (student) => student.studentId), ['s2', 's3'])
  assert.equal(h.state.pendingTeachingApplication, null)
  assert.equal(h.els.generationStatus.dataset.state, 'cancelled')
  assert.equal(h.timeouts.size, 0)
  assert.equal(h.intervals.size, 0)
})

test('stop clears an automatic reconnect timer instead of submitting again', async () => {
  const h = harness()
  let generations = 0
  h.context.fetch = async (url) => {
    if (url.endsWith('/cancel')) return new Response('{"cancelled":true}')
    generations += 1
    throw new TypeError('Failed to fetch')
  }
  const pending = h.context.generateFeedback()
  await flush()
  assert.equal(h.timeouts.size, 1)
  await h.context.stopFeedbackGeneration()
  await pending
  assert.equal(h.timeouts.size, 0)
  assert.equal(generations, 1)
})

test('late completion from stopped PDF preparation cannot finish or replace a newly started request', async () => {
  const h = harness()
  h.context.getSelectedCoursewareFiles = () => [new File(['pdf'], 'lesson.pdf')]
  let releaseOld
  h.context.appendPdfPreviewData = () => new Promise((resolve) => { releaseOld = resolve })
  const old = h.context.generateFeedback()
  const oldPayload = h.state.activeGeneration.fullPayload
  await h.context.stopFeedbackGeneration()
  oldPayload.students[0].remark = '停止后迟到的修改不能进入补试'
  assert.equal(h.state.partialGeneration.payload.students[0].remark, '本人备注1')
  let resolveNew
  h.context.requestFeedbackGeneration = () => new Promise((resolve) => { resolveNew = resolve })
  const next = h.context.retryIncompleteFeedbacks()
  const current = h.state.activeGeneration
  releaseOld()
  await old
  assert.equal(h.state.generating, true)
  assert.equal(h.state.activeGeneration, current)
  resolveNew(response({ feedbacks: [feedback(1), feedback(2), feedback(3)] }))
  await next
  assert.equal(h.state.feedbacks.length, 3)
})

test('a restored retry keeps the saved report format and never clears current inputs even if their text matches', async () => {
  const first = harness()
  first.payload.feedbackFormat = 'image'
  first.context.requestFeedbackGeneration = async () => response({ feedbacks: [feedback(1)] })
  await first.context.generateFeedback()
  await first.saved()
  const reload = harness(first.database)
  await reload.context.refreshGenerationRecovery()
  reload.context.restoreLastGeneration()
  assert.equal(reload.context.isImageFeedbackMode(), true)
  assert.equal(reload.els.feedbackFormatSelect.value, 'text')
  reload.context.requestFeedbackGeneration = async () => response({ feedbacks: [feedback(2), feedback(3)] })
  await reload.context.retryIncompleteFeedbacks()
  assert.equal(reload.context.isImageFeedbackMode(), true)
  assert.equal(reload.els.generationInstructionInput.value, '每人 300 字，结合本人表现')
})

test('only explicit update opts into reuse; each request sends the entire current roster and ordinary generation stays fresh', async () => {
  const h = harness()
  const requests = []
  h.context.requestFeedbackGeneration = async (formData) => {
    requests.push(JSON.parse(formData.get('payload')))
    return response({ feedbacks: [feedback(1), feedback(2), feedback(3)], savings: { reusedStudents: 2, generatedStudents: 1, coursewareCacheHits: 3 } })
  }
  await h.context.generateFeedback()
  assert.equal(h.els.updateChangedStudentsBtn.classList.contains('hidden'), false)
  h.payload.students[1].remark = '只有这名学生的备注改了'
  await h.context.generateFeedback({ reuseUnchanged: true })
  assert.equal(requests[1].reuseUnchangedFeedbacks, true)
  assert.deepEqual(requests[1].students.map((student) => student.id), ['s1', 's2', 's3'])
  assert.equal(requests[1].students[1].remark, '只有这名学生的备注改了')
  assert.equal(requests[1].generationInstruction, '每人 300 字，结合本人表现')
  assert.match(h.els.generationSavings.textContent, /沿用 2 名.*新生成 1 名.*沿用 3 段/)
  assert.doesNotMatch(h.els.generationSavings.textContent, /%|额度/)
  await h.context.generateFeedback()
  assert.equal(requests[0].reuseUnchangedFeedbacks, undefined)
  assert.equal(requests[2].reuseUnchangedFeedbacks, undefined)
  assert.notEqual(requests[1].generationRequestId, requests[2].generationRequestId)
})

function pendingStream(options) {
  let controller
  const body = new ReadableStream({ start(value) { controller = value } })
  options.signal.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true })
  return new Response(body, { headers: { 'X-Feedback-Stream': 'events' } })
}

test('reload during generation reconnects the exact original ID and body before a terminal partial result permits missing-only retry', async () => {
  const first = harness()
  const file = new File(['original lesson text'], 'lesson.txt', { type: 'text/plain' })
  first.context.getSelectedCoursewareFiles = () => [file]
  let originalBody
  first.context.fetch = async (url, options) => {
    originalBody = options.body
    const persisted = first.database.records.get('access:teacher-a')
    assert.equal(persisted.requestStarted, true, 'replay body must be saved before server work starts')
    return pendingStream(options)
  }
  const old = first.context.generateFeedback()
  await flush()
  const oldContext = first.state.activeGeneration
  first.context.applyGenerationProgress({ feedbacks: [feedback(1)] }, oldContext)
  await first.saved()
  const originalPayload = originalBody.get('payload')
  const reload = harness(first.database)
  await reload.context.refreshGenerationRecovery()
  reload.context.restoreLastGeneration()
  assert.equal(reload.els.generateBtn.textContent, '继续上次生成')
  assert.equal(reload.state.partialGeneration.resumeRequest.payload.generationRequestId, oldContext.requestId)
  // Simulate the old document disappearing, without cancelling the original server task.
  first.state.activeGeneration = null
  oldContext.controller.abort()
  await old
  let calls = 0
  reload.context.fetch = async (url, options) => {
    calls += 1
    const payload = JSON.parse(options.body.get('payload'))
    if (calls === 1) {
      assert.equal(options.body.get('payload'), originalPayload)
      assert.equal(payload.generationRequestId, oldContext.requestId)
      assert.deepEqual(payload.students.map((student) => student.id), ['s1', 's2', 's3'])
      assert.equal(await options.body.get('courseware').text(), 'original lesson text')
      assert.equal(options.body.get('courseware').name, 'lesson.txt')
      return new Response(JSON.stringify({ feedbacks: [feedback(1), feedback(2)], partial: true }))
    }
    assert.notEqual(payload.generationRequestId, oldContext.requestId)
    assert.deepEqual(payload.students.map((student) => student.id), ['s3'])
    return new Response(JSON.stringify({ feedbacks: [feedback(3)] }))
  }
  await reload.context.retryIncompleteFeedbacks()
  assert.equal(reload.state.partialGeneration.resumeRequest, undefined)
  assert.match(reload.els.generateBtn.textContent, /仅重试上次未完成/)
  assert.equal(reload.state.feedbacks[0].feedback, feedback(1).feedback)
  await reload.context.retryIncompleteFeedbacks()
  assert.equal(calls, 2)
  assert.equal(reload.state.feedbacks.length, 3)
})

test('reload during missing-only retry replays that retry roster and ID, even when fewer students remain locally', async () => {
  const first = harness()
  let calls = 0
  let retryBody
  first.context.fetch = async (url, options) => {
    calls += 1
    if (calls === 1) return new Response(JSON.stringify({ feedbacks: [feedback(1)], partial: true }))
    retryBody = options.body
    return pendingStream(options)
  }
  await first.context.generateFeedback()
  const retry = first.context.retryIncompleteFeedbacks()
  await flush()
  const retryContext = first.state.activeGeneration
  first.context.applyGenerationProgress({ feedbacks: [feedback(2)] }, retryContext)
  await first.saved()
  const persisted = first.database.records.get('access:teacher-a')
  assert.deepEqual(persisted.requestedPayload.students.map((student) => student.id), ['s2', 's3'])
  assert.deepEqual(persisted.payload.students.map((student) => student.id), ['s1', 's2', 's3'])
  const reload = harness(first.database)
  await reload.context.refreshGenerationRecovery()
  reload.context.restoreLastGeneration()
  assert.deepEqual(Array.from(reload.state.partialGeneration.failedStudents, (student) => student.studentId), ['s3'])
  assert.equal(reload.els.retryIncompleteBtn.textContent, '继续上次生成')
  first.state.activeGeneration = null
  retryContext.controller.abort()
  await retry
  reload.context.fetch = async (url, options) => {
    assert.equal(options.body.get('payload'), retryBody.get('payload'))
    assert.equal(JSON.parse(options.body.get('payload')).generationRequestId, retryContext.requestId)
    return new Response(JSON.stringify({ feedbacks: [feedback(2), feedback(3)] }))
  }
  await reload.context.retryIncompleteFeedbacks()
  assert.deepEqual(Array.from(reload.state.feedbacks, (item) => item.studentId), ['s1', 's2', 's3'])
  assert.equal(reload.state.feedbacks[0].feedback, feedback(1).feedback)
  assert.equal(reload.state.feedbacks[1].feedback, feedback(2).feedback)
})

test('unknown network outcome with zero results restores a same-ID continuation instead of starting a new generation', async () => {
  const first = harness()
  const requests = []
  first.context.fetch = async (url, options) => {
    requests.push(options.body.get('payload'))
    throw new TypeError('Failed to fetch')
  }
  const pending = first.context.generateFeedback()
  await flush()
  const scheduled = [...first.timeouts.values()]
  first.timeouts.clear()
  scheduled.forEach(({ callback }) => callback())
  await pending
  await first.saved()
  assert.equal(requests.length, 2)
  assert.equal(requests[0], requests[1])
  assert.equal(first.state.feedbacks.length, 0)
  assert.equal(first.els.generateBtn.textContent, '继续上次生成')
  const reload = harness(first.database)
  await reload.context.refreshGenerationRecovery()
  reload.context.restoreLastGeneration()
  assert.equal(reload.els.generateBtn.textContent, '继续上次生成')
  reload.context.fetch = async (url, options) => {
    assert.equal(options.body.get('payload'), requests[0])
    return new Response(JSON.stringify({ feedbacks: [feedback(1), feedback(2), feedback(3)] }))
  }
  await reload.context.generateFeedback()
  assert.equal(reload.state.feedbacks.length, 3)
})

test('discarding an active lesson cancels it once, preserves completed recovery, and ignores late completion and cancellation after a new lesson starts', async () => {
  const h = harness()
  let finishOld
  let finishNew
  let confirmCancel
  let generationCalls = 0
  const cancellations = []
  h.context.fetch = async (url, options) => {
    if (url.endsWith('/cancel')) {
      cancellations.push({ url, options })
      return new Promise((resolve) => { confirmCancel = resolve })
    }
    generationCalls += 1
    if (generationCalls === 1) return new Promise((resolve) => { finishOld = resolve })
    return new Promise((resolve) => { finishNew = resolve })
  }
  const old = h.context.generateFeedback()
  await flush()
  const oldContext = h.state.activeGeneration
  h.context.applyGenerationProgress({ feedbacks: [feedback(1)] }, oldContext)
  h.els.lessonTitleInput.value = '刚切换的新章节'
  h.context.handleClassLectureChange()
  assert.equal(oldContext.controller.signal.aborted, true)
  assert.equal(cancellations.length, 1)
  assert.equal(cancellations[0].url, `/api/generate-feedback/${oldContext.requestId}/cancel`)
  assert.equal(cancellations[0].options.credentials, 'same-origin')
  // A late final result can arrive after the caller has already abandoned this context.
  finishOld(new Response(JSON.stringify({ feedbacks: [feedback(1), feedback(2), feedback(3)] })))
  await old
  await h.saved()
  await flush()
  assert.equal(h.state.feedbacks.length, 0)
  assert.equal(h.state.generationRecovery.feedbacks[0].feedback, feedback(1).feedback)
  assert.equal(h.els.generationRecoveryBar.classList.contains('hidden'), false)
  assert.equal(h.els.lessonTitleInput.value, '刚切换的新章节')
  assert.equal(h.timeouts.size, 0)
  h.payload.lessonTitle = '刚切换的新章节'
  const next = h.context.generateFeedback()
  await flush()
  const newContext = h.state.activeGeneration
  const newStatus = h.els.generationStatus.textContent
  confirmCancel(new Response('{"cancelled":true}'))
  await flush()
  await h.saved()
  h.context.applyGenerationProgress({ feedbacks: [feedback(1), feedback(2)] }, oldContext)
  assert.equal(h.state.activeGeneration, newContext)
  assert.equal(h.state.generating, true)
  assert.equal(h.state.feedbacks.length, 0)
  assert.equal(h.els.generationStatus.textContent, newStatus)
  assert.equal(h.database.records.get('access:teacher-a').requestId, newContext.requestId)
  finishNew(new Response(JSON.stringify({ feedbacks: [feedback(1), feedback(2), feedback(3)] })))
  await next
  assert.equal(h.state.lastGeneratedPayload.lessonTitle, '刚切换的新章节')
  assert.equal(generationCalls, 2)
  assert.equal(cancellations.length, 1)
})

test('unconfirmed cancellation offers only a same-ID continuation and preserves that state across reload', async () => {
  const h = harness()
  h.context.fetch = async (url, options) => {
    if (url.endsWith('/cancel')) throw new TypeError('Failed to fetch')
    return pendingStream(options)
  }
  const pending = h.context.generateFeedback()
  await flush()
  const requestId = h.state.activeGeneration.requestId
  await h.context.stopFeedbackGeneration()
  await pending
  await h.saved()
  assert.equal(h.els.generateBtn.textContent, '继续上次生成')
  assert.equal(h.state.partialGeneration.resumeRequest.payload.generationRequestId, requestId)
  const reload = harness(h.database)
  await reload.context.refreshGenerationRecovery()
  reload.context.restoreLastGeneration()
  assert.equal(reload.els.generateBtn.textContent, '继续上次生成')
  assert.equal(reload.state.partialGeneration.resumeRequest.payload.generationRequestId, requestId)
})
