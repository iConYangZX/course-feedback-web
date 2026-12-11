'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { AsyncLocalStorage } = require('node:async_hooks')
const { readAIResponseText } = require('../lib/ai-response-stream')
const { normalizeAIProviderError } = require('../lib/ai-provider-error')

const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')
const replyText = '合成教材中已确认的教学事实。'
const completed = () => ({ status: 'completed', output_text: replyText })
const response = () => Response.json(completed())
const chatGPTConfig = { provider: 'chatgpt', model: 'synthetic-model', personalEpoch: 7 }
const apiConfig = (provider) => ({ provider, model: 'synthetic-model', baseUrl: 'https://synthetic.invalid/v1', apiKey: 'synthetic-not-a-real-key' })

function deferred() {
  let resolve
  let reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function context(controller = new AbortController()) {
  return { signal: controller.signal, savings: { aiRequests: 0 } }
}

function cancelledTransport(signal, { networkError = false } = {}) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(networkError ? new TypeError('fetch failed: synthetic network abort') : signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}

function harness(overrides = {}) {
  const generationContext = new AsyncLocalStorage()
  const personalAbort = new AbortController()
  const fetchCalls = []
  const chatGPTCalls = []
  const retryAttempts = []
  const deadlines = []
  const dispatcher = { syntheticDispatcher: true }
  const dependencies = {
    generationContext, personalAbort, personalEpoch: 7, PERSONAL_MODE: true,
    AI_REQUEST_RETRY_COUNT: 2, aiDispatcher: dispatcher,
    readAIResponseText, normalizeAIProviderError,
    fetch: async (url, options) => { fetchCalls.push({ url, options }); return response() },
    chatGPTInference: { request: async (options) => { chatGPTCalls.push(options); return completed() } },
    waitForRetry: async (attempt) => { retryAttempts.push(attempt) },
    // Any new deadline in the production wrappers is a regression. Provider
    // completion and explicit caller cancellation decide when these tests end.
    AbortSignal: {
      any: (signals) => AbortSignal.any(signals),
      timeout: (milliseconds) => { deadlines.push(milliseconds); throw new Error('unexpected generation deadline') }
    },
    setTimeout: (callback, milliseconds) => { deadlines.push(milliseconds); throw new Error('unexpected timer in transport wrapper') },
    console: { error() {}, warn() {}, log() {} },
    ...overrides
  }
  const declarations = [...source.matchAll(/^((?:async )?function (\w+)\([^\n]*\) \{[\s\S]*?^\})/gm)]
    .filter((match) => !Object.hasOwn(dependencies, match[2])).map((match) => match[1]).join('\n')
  const api = new Function(...Object.keys(dependencies), `${declarations}; return {
    requestChatGPTBody, requestTeachingTextAI, fetchAI, combineGenerationSignal,
    getGenerationCacheSession, getGenerationRequestCacheKey, getUsageClientId
  }`)(...Object.values(dependencies))
  return { ...api, generationContext, personalAbort, fetchCalls, chatGPTCalls, retryAttempts, deadlines, dispatcher }
}

test('explicit generation cancellation reaches ChatGPT through the real teaching-text wrappers without retry', async () => {
  const entered = deferred()
  const calls = []
  const api = harness({ chatGPTInference: { request: async (options) => {
    calls.push(options)
    entered.resolve()
    return cancelledTransport(options.signal)
  } } })
  const controller = new AbortController()
  const current = context(controller)
  const pending = api.generationContext.run(current, () => api.requestTeachingTextAI('合成课件正文', chatGPTConfig, {
    images: [{ pageNumber: 9, name: 'synthetic-page-9.png', dataUrl: 'data:image/png;base64,c3ludGhldGlj' }]
  }))
  await entered.promise
  const reason = new DOMException('synthetic explicit task cancel', 'AbortError')
  const rejected = assert.rejects(pending, (error) => error === reason)
  controller.abort(reason)
  await rejected
  assert.equal(calls.length, 1)
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(api.personalAbort.signal.aborted, false)
  assert.equal(calls[0].model, chatGPTConfig.model)
  assert.equal(calls[0].input[0].content[0].text, '合成课件正文')
  assert.ok(calls[0].input[0].content.some((part) => part.type === 'input_image'))
  assert.equal(current.savings.aiRequests, 1)
  assert.deepEqual(api.retryAttempts, [])
  assert.deepEqual(api.deadlines, [])
})

test('disconnecting ChatGPT also aborts a request that has its own live generation signal', async () => {
  const entered = deferred()
  let observed
  const api = harness({ chatGPTInference: { request: async (options) => {
    observed = options
    entered.resolve()
    return cancelledTransport(options.signal)
  } } })
  const controller = new AbortController()
  const pending = api.generationContext.run(context(controller), () => api.requestChatGPTBody({
    input: '合成课件', instructions: 'synthetic instruction', text: { format: { type: 'json_object' } }
  }, chatGPTConfig))
  await entered.promise
  const reason = new DOMException('synthetic account disconnected', 'AbortError')
  const rejected = assert.rejects(pending, (error) => error === reason)
  api.personalAbort.abort(reason)
  await rejected
  assert.equal(observed.signal.aborted, true)
  assert.equal(controller.signal.aborted, false)
  assert.deepEqual(observed.textFormat, { type: 'json_object' })
  assert.deepEqual(observed.input, [{ role: 'user', content: [{ type: 'input_text', text: '合成课件' }] }])
  assert.deepEqual(api.retryAttempts, [])
  assert.deepEqual(api.deadlines, [])
})

test('API Responses and chat transports receive generation abort and never retry an aborted network failure', async (t) => {
  for (const provider of ['openai', 'custom']) {
    await t.test(provider, async () => {
      const entered = deferred()
      const calls = []
      const api = harness({ fetch: async (url, options) => {
        calls.push({ url, options })
        entered.resolve()
        return cancelledTransport(options.signal, { networkError: true })
      } })
      const controller = new AbortController()
      const current = context(controller)
      const pending = api.generationContext.run(current, () => api.requestTeachingTextAI('synthetic teaching prompt', apiConfig(provider)))
      await entered.promise
      const reason = new DOMException('synthetic API request stopped', 'AbortError')
      const rejected = assert.rejects(pending, (error) => error === reason)
      controller.abort(reason)
      await rejected
      assert.equal(calls.length, 1)
      assert.equal(calls[0].options.signal, controller.signal)
      assert.equal(calls[0].options.signal.aborted, true)
      assert.equal(calls[0].options.dispatcher, api.dispatcher)
      assert.equal(calls[0].url, `https://synthetic.invalid/v1/${provider === 'openai' ? 'responses' : 'chat/completions'}`)
      assert.match(calls[0].options.body, /synthetic teaching prompt/)
      assert.equal(current.savings.aiRequests, 1)
      assert.deepEqual(api.retryAttempts, [])
      assert.deepEqual(api.deadlines, [])
    })
  }
})

test('fetchAI combines caller and task cancellation without replacing either signal', async (t) => {
  for (const source of ['caller', 'task']) {
    await t.test(source, async () => {
      const entered = deferred()
      let observed
      const api = harness({ fetch: async (url, options) => {
        observed = options.signal
        entered.resolve()
        return cancelledTransport(options.signal)
      } })
      const caller = new AbortController()
      const task = new AbortController()
      const pending = api.generationContext.run(context(task), () => api.fetchAI('https://synthetic.invalid/transport', { signal: caller.signal }))
      await entered.promise
      const reason = new DOMException(`synthetic ${source} stopped`, 'AbortError')
      const rejected = assert.rejects(pending, (error) => error === reason)
      ;(source === 'caller' ? caller : task).abort(reason)
      await rejected
      assert.equal(observed.aborted, true)
      assert.equal(observed.reason, reason)
      assert.equal(source === 'caller' ? task.signal.aborted : caller.signal.aborted, false)
      assert.deepEqual(api.retryAttempts, [])
    })
  }
})

test('a cancelled context never reaches either provider or schedules retry work', async () => {
  const api = harness()
  const controller = new AbortController()
  controller.abort(new DOMException('synthetic pre-cancelled task', 'AbortError'))
  const current = context(controller)
  for (const config of [chatGPTConfig, apiConfig('openai'), apiConfig('custom')]) {
    await assert.rejects(api.generationContext.run(current, () => api.requestTeachingTextAI('unused prompt', config)), { name: 'AbortError' })
  }
  await assert.rejects(api.generationContext.run(current, () => api.fetchAI('https://synthetic.invalid/unused')), { name: 'AbortError' })
  assert.equal(current.savings.aiRequests, 0)
  assert.deepEqual(api.fetchCalls, [])
  assert.deepEqual(api.chatGPTCalls, [])
  assert.deepEqual(api.retryAttempts, [])
  assert.deepEqual(api.deadlines, [])
})

test('requests outside generation retain the prior signal behavior and successful response handling', async () => {
  const api = harness()
  const caller = new AbortController()
  assert.equal(api.combineGenerationSignal(), undefined)
  assert.equal(api.combineGenerationSignal(caller.signal), caller.signal)
  assert.equal(await api.requestTeachingTextAI('synthetic direct helper', chatGPTConfig), replyText)
  assert.equal(api.chatGPTCalls[0].signal, api.personalAbort.signal)
  assert.equal(await api.requestTeachingTextAI('synthetic direct helper', apiConfig('openai')), replyText)
  assert.equal(await api.requestTeachingTextAI('synthetic direct helper', apiConfig('custom')), replyText)
  assert.ok(api.fetchCalls.every((call) => !Object.hasOwn(call.options, 'signal')))
  await api.fetchAI('https://synthetic.invalid/explicit-signal', { signal: caller.signal })
  assert.equal(api.fetchCalls.at(-1).options.signal, caller.signal)
  assert.deepEqual(api.retryAttempts, [])
  assert.deepEqual(api.deadlines, [])
})

test('slow generation keeps waiting for completion without adding a timeout or deadline', async () => {
  const entered = deferred()
  const finish = deferred()
  let observed
  const api = harness({ fetch: async (url, options) => { observed = options; entered.resolve(); return finish.promise } })
  const controller = new AbortController()
  const pending = api.generationContext.run(context(controller), () => api.requestTeachingTextAI('synthetic slow completion', apiConfig('custom')))
  await entered.promise
  await new Promise(setImmediate)
  assert.equal(observed.signal.aborted, false)
  assert.deepEqual(api.deadlines, [])
  assert.equal(Object.hasOwn(observed, 'timeout'), false)
  assert.equal(Object.hasOwn(observed, 'headersTimeout'), false)
  assert.equal(Object.hasOwn(observed, 'bodyTimeout'), false)
  finish.resolve(response())
  assert.equal(await pending, replyText)
  assert.deepEqual(api.retryAttempts, [])
})

test('separate asynchronous generation contexts cannot cancel each other', async () => {
  const bothEntered = deferred()
  const finishSecond = deferred()
  const observed = []
  const api = harness({ chatGPTInference: { request: async (options) => {
    observed.push(options)
    if (observed.length === 2) bothEntered.resolve()
    return observed.length === 1 ? cancelledTransport(options.signal) : finishSecond.promise
  } } })
  const first = new AbortController()
  const second = new AbortController()
  const firstContext = context(first)
  const secondContext = context(second)
  const one = api.generationContext.run(firstContext, () => api.requestTeachingTextAI('synthetic first task', chatGPTConfig))
  const two = api.generationContext.run(secondContext, () => api.requestTeachingTextAI('synthetic second task', chatGPTConfig))
  const rejected = assert.rejects(one, { name: 'AbortError' })
  await bothEntered.promise
  first.abort()
  await rejected
  assert.equal(observed[0].signal.aborted, true)
  assert.equal(observed[1].signal.aborted, false)
  finishSecond.resolve(completed())
  assert.equal(await two, replyText)
  assert.equal(firstContext.savings.aiRequests, 1)
  assert.equal(secondContext.savings.aiRequests, 1)
  assert.deepEqual(api.retryAttempts, [])
})

test('an obsolete personal connection epoch is rejected before ChatGPT transport starts', async () => {
  const api = harness()
  await assert.rejects(api.requestChatGPTBody({ input: 'synthetic old connection' }, { ...chatGPTConfig, personalEpoch: 6 }),
    (error) => error.code === 'CHATGPT_CONNECTION_CHANGED' && error.nonRetryable === true)
  assert.deepEqual(api.chatGPTCalls, [])
  assert.deepEqual(api.fetchCalls, [])
})

test('personal cache owners stay stable per ChatGPT account and isolate an account switch without changing usage ownership', async () => {
  let accountId = 'a'.repeat(64)
  const api = harness({ chatGPTAuth: { getStatus: async () => ({ connected: true, accountId }) } })
  const session = { accountId: 'personal-local', username: '合成本地教师', role: 'admin', dailyLimit: null }
  const first = await api.getGenerationCacheSession(session)
  const repeat = await api.getGenerationCacheSession(session)
  assert.deepEqual(first, repeat)
  assert.equal(first.generationOwner, `account:personal-local:chatgpt:${'a'.repeat(64)}`)
  assert.equal(api.getUsageClientId(first), 'account:personal-local')
  assert.equal(Object.hasOwn(session, 'generationOwner'), false)
  accountId = 'b'.repeat(64)
  const switched = await api.getGenerationCacheSession(session)
  assert.notEqual(switched.generationOwner, first.generationOwner)
  assert.notEqual(api.getGenerationRequestCacheKey(switched, { generationRequestId: 'same-request-id' }),
    api.getGenerationRequestCacheKey(first, { generationRequestId: 'same-request-id' }))
  assert.equal(api.getUsageClientId(switched), api.getUsageClientId(first))
  accountId = 'a'.repeat(64)
  assert.equal((await api.getGenerationCacheSession(session)).generationOwner, first.generationOwner)
  assert.deepEqual(api.fetchCalls, [])
  assert.deepEqual(api.chatGPTCalls, [])
})

test('unknown personal identities cannot fall back to a shared local cache owner', async () => {
  for (const status of [{ connected: false, accountId: 'a'.repeat(64) }, { connected: true, accountId: '' }, { connected: true }]) {
    const api = harness({ chatGPTAuth: { getStatus: async () => status } })
    await assert.rejects(api.getGenerationCacheSession({ accountId: 'personal-local' }), /连接 ChatGPT/)
    assert.deepEqual(api.fetchCalls, [])
    assert.deepEqual(api.chatGPTCalls, [])
  }
})

test('ordinary account cache ownership remains unchanged without a ChatGPT status lookup', async () => {
  const api = harness({ PERSONAL_MODE: false, chatGPTAuth: { getStatus: async () => { throw new Error('must not inspect ChatGPT for ordinary accounts') } } })
  const session = { accountId: 'synthetic-teaching-account', role: 'user' }
  assert.equal(await api.getGenerationCacheSession(session), session)
  assert.equal(api.getGenerationRequestCacheKey(session, { generationRequestId: 'synthetic-request' }), 'account:synthetic-teaching-account:synthetic-request')
  assert.deepEqual(api.fetchCalls, [])
  assert.deepEqual(api.chatGPTCalls, [])
})
