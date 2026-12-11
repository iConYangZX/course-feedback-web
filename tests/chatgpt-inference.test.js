const test = require('node:test')
const assert = require('node:assert/strict')
const { createChatGPTInference } = require('../lib/chatgpt-inference')

const encoder = new TextEncoder()
const frame = (event) => `data: ${JSON.stringify(event)}\n\n`
const result = { id: 'resp_test', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '已完成🙂' }] }] }
const complete = () => frame({ type: 'response.completed', response: result })
const input = [{ role: 'user', content: [{ type: 'input_text', text: '生成本章反馈' }, { type: 'input_image', image_url: 'data:image/png;base64,dGVzdA==' }] }]

function streamedResponse(text, { segments = [text.length], close = true, failAfterData = false, cancel } = {}) {
  const bytes = encoder.encode(text)
  let offset = 0
  let segment = 0
  let cancelled = false
  const response = new Response(new ReadableStream({
    pull(controller) {
      if (offset < bytes.length) {
        const size = segments[segment++ % segments.length]
        controller.enqueue(bytes.slice(offset, offset + size))
        offset += size
      } else if (failAfterData) controller.error(new Error('HTTP/2 disconnected'))
      else if (close) controller.close()
    },
    cancel() { cancelled = true; return cancel && cancel() }
  }), { headers: { 'Content-Type': 'text/event-stream', 'x-request-id': 'req_test' } })
  return { response, cancelled: () => cancelled }
}

function client(fetchImpl, auth = {}) {
  return createChatGPTInference({
    auth: {
      getAccessToken: async () => 'fake-only-test-token',
      listModels: async () => [{ slug: 'account-model', display_name: 'Account model', visibility: 'list' }],
      ...auth
    },
    fetchImpl,
    retryDelayMs: 0
  })
}

test('uses only the subscription Responses contract, preserving image input and schema', async () => {
  let observed
  const schema = { type: 'json_schema', name: 'feedback', strict: true, schema: { type: 'object' } }
  const ai = client(async (url, options) => { observed = { url, options }; return streamedResponse(complete()).response })
  assert.deepEqual(await ai.request({
    input, instructions: '只使用所选章节', textFormat: schema,
    max_output_tokens: 9000, maxOutputTokens: 9000, temperature: 0.5,
    stream: false, store: true, apiKey: 'never-use', baseUrl: 'https://not-openai.invalid'
  }), result)
  assert.equal(observed.url, 'https://api.openai.com/v1/responses')
  assert.equal(observed.options.headers.Authorization, 'Bearer fake-only-test-token')
  assert.equal(observed.options.redirect, 'error')
  assert.deepEqual(JSON.parse(observed.options.body), {
    model: 'account-model', input, store: false, stream: true,
    instructions: '只使用所选章节', text: { format: schema }
  })
})

test('rejects system-role input and malformed input without making a request', async () => {
  let calls = 0
  const ai = client(async () => { calls++ })
  for (const badInput of ['prompt', [], [{ role: 'system', content: 'private prompt' }], [null]]) {
    await assert.rejects(ai.request({ input: badInput }), (error) => error.code === 'CHATGPT_INPUT_INVALID' && error.nonRetryable)
  }
  assert.equal(calls, 0)
})

test('model discovery uses account catalog order and never chooses a hidden model', async () => {
  let observed
  const ai = client(async (_, options) => { observed = JSON.parse(options.body); return streamedResponse(complete()).response }, {
    listModels: async () => ({ models: [{ slug: 'hidden', visibility: 'hidden' }, { slug: 'first', visibility: 'list' }, { slug: 'second', visibility: 'list' }] })
  })
  await ai.request({ input })
  assert.equal(observed.model, 'first')
})

test('UTF-8 chunks, CRLF, multiline data and named completion work on an open socket', async () => {
  const events = []
  const sample = streamedResponse(': heartbeat\r\n\r\n' + frame({ type: 'response.output_text.delta', delta: '正在生成🙂' }).replaceAll('\n', '\r\n')
    + `event: response.completed\r\ndata: {\r\ndata: "response": ${JSON.stringify(result)}\r\ndata: }\r\n\r\n`, { close: false, segments: [1, 3, 2] })
  assert.deepEqual(await client(async () => sample.response).request({ input, onProgress: (event) => events.push(event.type) }), result)
  assert.deepEqual(events, ['response.output_text.delta', 'response.completed'])
  assert.equal(sample.cancelled(), true)
  assert.equal(sample.response.body.locked, false)
})

test('completed response stops without awaiting socket closure or cancellation', async () => {
  const sample = streamedResponse(complete() + 'data: invalid trailing frame\n\n', { close: false, cancel: () => new Promise(() => {}) })
  assert.deepEqual(await client(async () => sample.response).request({ input }), result)
  assert.equal(sample.cancelled(), true)
})

test('clean EOF, DONE, abrupt failure and incomplete response never return partial feedback', async () => {
  const partial = frame({ type: 'response.output_text.delta', delta: '部分学生反馈' })
  for (const [text, options, expected] of [
    [partial, {}, 'CHATGPT_STREAM_INTERRUPTED'],
    [partial + 'data: [DONE]\n\n', {}, 'CHATGPT_STREAM_INTERRUPTED'],
    [partial, { failAfterData: true }, 'CHATGPT_STREAM_INTERRUPTED'],
    [partial + frame({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } }), {}, 'CHATGPT_RESPONSE_INCOMPLETE']
  ]) {
    let calls = 0
    const sample = streamedResponse(text, options)
    const ai = client(async () => { calls++; return sample.response })
    await assert.rejects(ai.request({ input }), (error) => error.code === expected && error.httpRetryExhausted)
    assert.equal(calls, 1)
    assert.equal(sample.response.body.locked, false)
  }
})

test('usage limit arriving after partial output preserves its terminal code and is never retried', async () => {
  let calls = 0
  const terminal = { type: 'response.failed', response: { status: 'failed', error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit hit' } } }
  const sample = streamedResponse(frame({ type: 'response.output_text.delta', delta: '看似完成的内容' }) + frame(terminal), { close: false })
  const ai = client(async () => { calls++; return sample.response })
  await assert.rejects(ai.request({ input }), (error) => {
    assert.equal(error.code, 'CHATGPT_USAGE_LIMIT')
    assert.equal(error.providerCode, 'subscription_sharing_usage_limit_exceeded')
    assert.equal(error.status, 429)
    assert.equal(error.httpStatus, 200)
    assert.equal(error.nonRetryable, true)
    assert.equal(error.requestId, 'req_test')
    assert.equal(error.usageUrl, 'https://chatgpt.com/settings/usage')
    return true
  })
  assert.equal(calls, 1)
  assert.equal(sample.cancelled(), true)
})

test('pre-stream quota, permission and invalid-capability errors are not retried', async () => {
  for (const [status, code] of [[429, 'subscription_sharing_usage_limit_exceeded'], [403, 'subscription_sharing_user_not_eligible'], [403, 'chatpass_v2_scope_not_authorized'], [400, 'subscription_sharing_unsupported_capability']]) {
    let calls = 0
    const body = { error: { code, message: 'upstream detail', param: 'model' } }
    const ai = client(async () => { calls++; return Response.json(body, { status, headers: { 'x-request-id': 'req_error' } }) })
    await assert.rejects(ai.request({ input }), (error) => error.providerCode === code && error.nonRetryable && error.param === 'model' && error.requestId === 'req_error')
    assert.equal(calls, 1)
  }
})

test('direct admission detail body keeps diagnostics without treating it as code or displaying it', async () => {
  const body = { detail: 'region admission failed <script>bad</script>' }
  await assert.rejects(client(async () => Response.json(body, { status: 403 })).request({ input }), (error) => {
    assert.deepEqual(error.responseBody, body)
    assert.equal(error.providerCode, '')
    assert.equal(error.status, 403)
    assert.equal(error.nonRetryable, true)
    assert.ok(!error.message.includes('<script>'))
    return true
  })
})

test('temporary pre-stream 503 gets only one bounded retry', async () => {
  for (const fail of [() => Response.json({ detail: 'unavailable' }, { status: 503 })]) {
    let calls = 0
    const ai = client(async () => { calls++; return calls === 1 ? fail() : streamedResponse(complete()).response })
    assert.deepEqual(await ai.request({ input }), result)
    assert.equal(calls, 2)
    calls = 0
    await assert.rejects(client(async () => { calls++; return fail() }).request({ input }), (error) => error.httpRetryExhausted && error.retryable)
    assert.equal(calls, 2)
  }
})

test('unknown network failure is not replayed because upstream may already have accepted the request', async () => {
  let calls = 0
  await assert.rejects(client(async () => { calls++; throw new TypeError('fetch failed') }).request({ input }),
    (error) => error.code === 'CHATGPT_NETWORK_ERROR' && error.httpRetryExhausted)
  assert.equal(calls, 1)
})

test('temporary failure after streaming begins is not automatically replayed', async () => {
  let calls = 0
  const ai = client(async () => {
    calls++
    return streamedResponse(frame({ type: 'response.created' }) + frame({ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_unavailable' } } })).response
  })
  await assert.rejects(ai.request({ input }), (error) => error.providerCode === 'subscription_sharing_usage_unavailable' && error.httpRetryExhausted)
  assert.equal(calls, 1)
})

test('a broken HTTP error body retains the status and never retries permission errors', async () => {
  let calls = 0
  const ai = client(async () => {
    calls++
    return new Response(new ReadableStream({ start(controller) { controller.error(new Error('network detail')) } }), { status: 403 })
  })
  await assert.rejects(ai.request({ input }), (error) => error.status === 403 && error.nonRetryable && !error.message.includes('network detail'))
  assert.equal(calls, 1)
})

test('abort is propagated without retry before a request and while streaming', async () => {
  const aborted = new AbortController()
  aborted.abort()
  let calls = 0
  const ai = client(async () => { calls++; return streamedResponse(complete()).response })
  await assert.rejects(ai.request({ input, signal: aborted.signal }), { name: 'AbortError' })
  assert.equal(calls, 0)

  const active = new AbortController()
  const sample = streamedResponse(frame({ type: 'response.output_text.delta', delta: '部分' }), { close: false })
  await assert.rejects(client(async () => sample.response).request({ input, signal: active.signal, onProgress: () => active.abort() }), { name: 'AbortError' })
  assert.equal(sample.cancelled(), true)
  assert.equal(sample.response.body.locked, false)
})

test('plain JSON, malformed SSE and malformed completed payloads fail explicitly', async () => {
  for (const text of [JSON.stringify(result), 'data: invalid\n\n', frame({ type: 'response.completed', response: { status: 'failed' } })]) {
    await assert.rejects(client(async () => streamedResponse(text).response).request({ input }), (error) => ['CHATGPT_STREAM_INVALID', 'CHATGPT_STREAM_INTERRUPTED'].includes(error.code))
  }
})

test('completion at EOF without a trailing blank line is accepted', async () => {
  assert.deepEqual(await client(async () => streamedResponse(complete().trimEnd()).response).request({ input }), result)
})

// Use the production text extractor without importing or starting the server.
const fs = require('node:fs')
const path = require('node:path')
const serverSource = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')
const extractorNames = ['extractAIContentText', 'extractAIResponseText']
const extractorSource = extractorNames.map((name) => serverSource.match(new RegExp(`^function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm'))[0]).join('\n')
const extractProductionText = new Function('normalizeAIProviderError', `${extractorSource}; return extractAIResponseText`)(() => new Error('Provider error'))
const emptyCompletion = () => frame({ type: 'response.completed', response: { id: 'response_empty_output', status: 'completed', output: [] } })
const item = (text, phase = 'final_answer') => ({ id: 'message_final', type: 'message', role: 'assistant', phase, status: 'completed', content: [{ type: 'output_text', text }] })

test('actual SIWC astra event shape retains finalized text when completion output is empty', async () => {
  const text = '第04讲：直线综合。重点为两条直线的交点坐标。'
  const stream = [
    { type: 'response.created', response: { status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item(''), status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'message_final', part: { type: 'output_text', text: '' } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'message_final', delta: text.slice(0, 8) },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'message_final', delta: text.slice(8) },
    { type: 'response.output_text.done', output_index: 0, content_index: 0, item_id: 'message_final', text },
    { type: 'response.content_part.done', output_index: 0, content_index: 0, item_id: 'message_final', part: { type: 'output_text', text } },
    { type: 'response.output_item.done', output_index: 0, item: item(text) }
  ].map(frame).join('') + emptyCompletion()
  let calls = 0
  const parsed = await client(async () => { calls++; return streamedResponse(stream, { segments: [1, 5, 17] }).response }).request({ input })
  assert.equal(extractProductionText(parsed), text)
  assert.equal(parsed.output[0].phase, 'final_answer')
  assert.equal(parsed.output[0].content[0].text, text)
  assert.equal(calls, 1)
})

test('item done and content/text done are each recoverable only after response completion', async () => {
  const expected = '本章学习直线综合。'
  for (const event of [
    { type: 'response.output_item.done', output_index: 0, item: item(expected) },
    { type: 'response.content_part.done', output_index: 0, content_index: 0, part: { type: 'output_text', text: expected } },
    { type: 'response.output_text.done', output_index: 0, content_index: 0, text: expected },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: expected }
  ]) {
    const parsed = await client(async () => streamedResponse(frame(event) + emptyCompletion()).response).request({ input })
    assert.equal(extractProductionText(parsed), expected)
    await assert.rejects(client(async () => streamedResponse(frame(event)).response).request({ input }),
      (error) => error.code === 'CHATGPT_STREAM_INTERRUPTED')
  }
})

test('final item snapshots override earlier deltas and done text without duplicating content', async () => {
  const stream = [
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '较早片段' },
    { type: 'response.output_text.done', output_index: 0, content_index: 0, text: '完整文本' },
    { type: 'response.content_part.done', output_index: 0, content_index: 0, part: { type: 'output_text', text: '完成正文' } },
    { type: 'response.output_item.done', output_index: 0, item: item('最终正文') }
  ].map(frame).join('') + emptyCompletion()
  assert.equal(extractProductionText(await client(async () => streamedResponse(stream).response).request({ input })), '最终正文')
})

test('interleaved items and parts retain order while excluding reasoning and commentary', async () => {
  const stream = [
    { type: 'response.output_item.added', output_index: 0, item: { id: 'reasoning', type: 'reasoning', summary: [] } },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: '不可当作正文' },
    { type: 'response.output_item.done', output_index: 1, item: { ...item('正在读取课件', 'commentary'), id: 'commentary' } },
    { type: 'response.output_item.added', output_index: 2, item: { ...item(''), content: [] } },
    { type: 'response.output_text.delta', output_index: 2, content_index: 1, item_id: 'message_final', delta: '第二部分' },
    { type: 'response.output_text.delta', output_index: 2, content_index: 0, item_id: 'message_final', delta: '第一部分；' }
  ].map(frame).join('') + emptyCompletion()
  const parsed = await client(async () => streamedResponse(stream).response).request({ input })
  assert.equal(extractProductionText(parsed), '第一部分；第二部分')
  assert.equal(parsed.output.length, 1)
})

test('full terminal output also excludes commentary when final answer is available', async () => {
  const terminal = { status: 'completed', output: [{ ...item('正在处理', 'commentary'), id: 'commentary' }, item('正式反馈')] }
  const parsed = await client(async () => streamedResponse(frame({ type: 'response.completed', response: terminal })).response).request({ input })
  assert.equal(extractProductionText(parsed), '正式反馈')
})

test('empty text placeholders in terminal output cannot erase finalized item text', async () => {
  const stream = frame({ type: 'response.output_item.done', output_index: 0, item: item('已确认的完整正文') })
    + frame({ type: 'response.completed', response: { status: 'completed', output: [item('')] } })
  const parsed = await client(async () => streamedResponse(stream).response).request({ input })
  assert.equal(extractProductionText(parsed), '已确认的完整正文')
})

test('native output_text does not preserve commentary in the returned output array', async () => {
  const terminal = { status: 'completed', output_text: '正式反馈', output: [{ ...item('正在处理', 'commentary'), id: 'commentary' }, item('正式反馈')] }
  const parsed = await client(async () => streamedResponse(frame({ type: 'response.completed', response: terminal })).response).request({ input })
  assert.equal(extractProductionText(parsed), '正式反馈')
  assert.equal(parsed.output.length, 1)
  assert.equal(parsed.output[0].phase, 'final_answer')
})

test('completed empty, commentary-only and reasoning-only outputs fail once without a spending retry', async () => {
  for (const prefix of ['',
    frame({ type: 'response.output_item.done', output_index: 0, item: item('我正在分析', 'commentary') }),
    frame({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', summary: [{ type: 'summary_text', text: '不是正文' }] } })
  ]) {
    let calls = 0
    await assert.rejects(client(async () => { calls++; return streamedResponse(prefix + emptyCompletion()).response }).request({ input }),
      (error) => error.code === 'CHATGPT_EMPTY_OUTPUT' && error.httpRetryExhausted && error.nonRetryable && Boolean(error.diagnostics))
    assert.equal(calls, 1)
  }
})

test('refusal and failure after finalized text never return apparently completed feedback', async () => {
  const done = frame({ type: 'response.output_text.done', output_index: 0, content_index: 0, text: '部分已完成' })
  await assert.rejects(client(async () => streamedResponse(done + frame({ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } })).response).request({ input }),
    (error) => error.code === 'CHATGPT_USAGE_LIMIT')
  await assert.rejects(client(async () => streamedResponse(frame({ type: 'response.output_item.done', output_index: 0, item: { ...item(''), content: [{ type: 'refusal', refusal: '不能处理' }] } }) + emptyCompletion()).response).request({ input }),
    (error) => error.code === 'CHATGPT_RESPONSE_REFUSED' && error.nonRetryable)
})

test('terminal output_text shorthand remains supported', async () => {
  const response = { status: 'completed', output_text: '直接返回正文' }
  assert.equal(extractProductionText(await client(async () => streamedResponse(frame({ type: 'response.completed', response })).response).request({ input })), '直接返回正文')
})
