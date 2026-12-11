const { setTimeout: delay } = require('node:timers/promises')

const RESPONSES_URL = 'https://api.openai.com/v1/responses'
const USAGE_URL = 'https://chatgpt.com/settings/usage'
const ERROR_DETAILS = {
  subscription_sharing_user_not_eligible: ['CHATGPT_PLAN_UNAVAILABLE', '当前 ChatGPT 账号或工作区暂不支持会员额度连接，请检查账号的使用资格。', 403],
  subscription_sharing_usage_limit_exceeded: ['CHATGPT_USAGE_LIMIT', 'ChatGPT 的应用共享额度已达上限，已停止继续生成。请到 ChatGPT「设置 → 用量」查看可用额度或等待恢复。', 429],
  subscription_sharing_usage_unavailable: ['CHATGPT_USAGE_UNAVAILABLE', '暂时无法查询 ChatGPT 可用额度，请稍后重试。', 503],
  subscription_sharing_unsupported_capability: ['CHATGPT_UNSUPPORTED_CAPABILITY', '当前 ChatGPT 连接不支持此次请求的模型或功能，请更换可用模型后重试。', 400],
  subscription_sharing_route_not_supported: ['CHATGPT_ROUTE_UNSUPPORTED', 'ChatGPT 连接接口暂不支持此次请求，请检查连接配置。', 403],
  subscription_sharing_invalid_user: ['CHATGPT_IDENTITY_INVALID', 'ChatGPT 未能验证当前账号，请检查登录状态并重新连接。', 401],
  chatpass_v2_scope_not_authorized: ['CHATGPT_PERMISSION_REQUIRED', '当前连接没有使用 ChatGPT 会员额度的权限，请重新授权并允许使用会员额度。', 403],
  chatpass_v2_invalid_authorization_context: ['CHATGPT_PERMISSION_REQUIRED', '当前 ChatGPT 授权无效，请检查账号并重新连接。', 403],
  subscription_sharing_user_unavailable: ['CHATGPT_ACCOUNT_UNAVAILABLE', 'ChatGPT 暂时无法读取账号信息，请稍后重试。', 503]
}

function inferenceError(message, details = {}) {
  return Object.assign(new Error(message), { code: 'CHATGPT_REQUEST_FAILED', ...details })
}

function providerError(body, status, requestId) {
  const detail = body && typeof body === 'object'
    ? body.error || (body.response && body.response.error) || body
    : {}
  const providerCode = typeof detail.code === 'string' ? detail.code : ''
  const mapping = ERROR_DETAILS[providerCode]
  const resolvedStatus = mapping ? mapping[2] : status
  const transient = resolvedStatus === 503
  let message = mapping && mapping[1]
  if (!message) {
    if (status === 401) message = 'ChatGPT 登录或会员额度授权未通过验证，请检查账号后重新连接。'
    else if (status === 403) message = '当前 ChatGPT 连接受到账号、权限或地区限制，请检查账号的使用资格。'
    else if (status === 429) message = 'ChatGPT 当前请求过多或已达到使用限制，已停止继续生成，请稍后重试。'
    else if (status === 503) message = 'ChatGPT 服务暂时不可用，请稍后重试。'
    else if (status === 400) message = 'ChatGPT 无法接受此次生成请求，请检查当前模型是否支持所选功能。'
    else message = `ChatGPT 请求失败${status ? `（HTTP ${status}）` : ''}，请稍后重试。`
  }
  return inferenceError(message, {
    code: mapping ? mapping[0] : `CHATGPT_HTTP_${status || 'ERROR'}`,
    status: resolvedStatus,
    httpStatus: status,
    providerCode,
    param: typeof detail.param === 'string' ? detail.param : undefined,
    requestId: requestId || undefined,
    // Keep the original provider body for diagnostics, without adding tokens or
    // reflecting provider-controlled strings into the user-facing message.
    responseBody: body,
    transient,
    retryable: transient,
    nonRetryable: !transient,
    ...(resolvedStatus === 429 ? { usageUrl: USAGE_URL } : {})
  })
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    throw signal.reason && signal.reason.name === 'AbortError'
      ? signal.reason
      : new DOMException('生成已取消', 'AbortError')
  }
}

function streamError(code, message, requestId, extra = {}) {
  return inferenceError(message, {
    code,
    requestId: requestId || undefined,
    retryable: code === 'CHATGPT_STREAM_INTERRUPTED',
    transient: code === 'CHATGPT_STREAM_INTERRUPTED',
    nonRetryable: code !== 'CHATGPT_STREAM_INTERRUPTED',
    httpRetryExhausted: true,
    ...extra
  })
}

function createOutputAccumulator(requestId) {
  const items = new Map()
  const itemIds = new Map()
  const eventCounts = {}
  const getItem = (event, item = {}) => {
    const id = item.id || event.item_id
    if (id && itemIds.has(id)) return itemIds.get(id)
    const index = Number.isInteger(event.output_index) && event.output_index >= 0 ? event.output_index : 0
    let state = items.get(index)
    if (!state) {
      state = { index, metadata: {}, parts: new Map() }
      items.set(index, state)
    }
    if (id) itemIds.set(id, state)
    return state
  }
  const setPart = (state, index, part, priority) => {
    if (!part || !['output_text', 'refusal'].includes(part.type)) return
    const previous = state.parts.get(index)
    if (previous && previous.priority > priority) return
    // Completion may repeat an empty content placeholder as well as an empty
    // output array. Keep text already confirmed by a text/part/item done event.
    if (priority === 4 && part.type === 'output_text' && !(typeof part.text === 'string' && part.text.trim())
      && previous && previous.priority >= 1 && previous.part.type === 'output_text' && previous.part.text) return
    state.parts.set(index, { part: { ...part }, priority })
  }
  const setItem = (event, priority) => {
    if (!event.item || typeof event.item !== 'object') return
    const state = getItem(event, event.item)
    const { content, ...metadata } = event.item
    state.metadata = { ...state.metadata, ...metadata }
    if (Array.isArray(content)) content.forEach((part, index) => setPart(state, index, part, priority))
  }
  const consume = (event) => {
    eventCounts[event.type] = (eventCounts[event.type] || 0) + 1
    if (event.type === 'response.output_item.added') setItem(event, 0)
    else if (event.type === 'response.output_item.done') setItem(event, 3)
    else if (['response.content_part.added', 'response.content_part.done'].includes(event.type)) {
      setPart(getItem(event), event.content_index || 0, event.part, event.type.endsWith('.done') ? 2 : 0)
    } else if (['response.output_text.delta', 'response.output_text.done', 'response.refusal.delta', 'response.refusal.done'].includes(event.type)) {
      const state = getItem(event)
      const index = event.content_index || 0
      const isRefusal = event.type.startsWith('response.refusal.')
      const key = isRefusal ? 'refusal' : 'text'
      const type = isRefusal ? 'refusal' : 'output_text'
      if (event.type.endsWith('.done')) {
        if (typeof event[key] === 'string') setPart(state, index, { type, [key]: event[key] }, 1)
      } else if (typeof event.delta === 'string') {
        const previous = state.parts.get(index)
        if (!previous || previous.priority === 0) {
          setPart(state, index, { type, [key]: ((previous && previous.part[key]) || '') + event.delta }, 0)
        }
      }
    }
  }
  const complete = (response) => {
    // SIWC can send all content in item/text events, then an empty output array
    // on response.completed. A completed response authorizes using those events;
    // text/item .done alone never authorizes accepting a partial generation.
    if (Array.isArray(response.output)) {
      response.output.forEach((item, output_index) => setItem({ item, output_index }, 4))
    }
    const messages = [...items.values()].sort((left, right) => left.index - right.index)
      .filter(({ metadata }) => (!metadata.type || metadata.type === 'message') && (!metadata.role || metadata.role === 'assistant'))
    const finalMessages = messages.filter(({ metadata }) => metadata.phase === 'final_answer')
    const selected = finalMessages.length ? finalMessages : messages.filter(({ metadata }) => !metadata.phase)
    const output = selected.map(({ metadata, parts }) => ({
      type: 'message', role: 'assistant', ...metadata,
      content: [...parts.entries()].sort(([left], [right]) => left - right).map(([, { part }]) => part)
    }))
    if (output.some((item) => item.status === 'incomplete')) {
      throw streamError('CHATGPT_RESPONSE_INCOMPLETE', 'ChatGPT 提前结束了生成，未完成内容不会作为正式结果，请稍后重试。', requestId)
    }
    if (output.some((item) => item.content.some((part) => part.type === 'refusal'))) {
      throw streamError('CHATGPT_RESPONSE_REFUSED', 'ChatGPT 未能处理本次课件，请检查材料内容后重试。', requestId)
    }
    const text = output.map((item) => item.content.filter((part) => part.type === 'output_text' && typeof part.text === 'string')
      .map((part) => part.text).join('')).filter((part) => part.trim()).join('\n')
      || (!messages.length && typeof response.output_text === 'string' ? response.output_text : '')
    if (!text.trim()) {
      throw streamError('CHATGPT_EMPTY_OUTPUT', 'ChatGPT 已结束本次请求，但没有返回可用正文；已停止自动重试以避免继续消耗额度，请稍后重试。', requestId, {
        diagnostics: { eventCounts, outputTypes: [...items.values()].map(({ metadata }) => ({ type: metadata.type || 'message', phase: metadata.phase || null })) }
      })
    }
    const originalText = typeof response.output_text === 'string' && response.output_text.trim()
      ? response.output_text
      : (Array.isArray(response.output) ? response.output : []).map((item) => (Array.isArray(item.content) ? item.content : [])
        .map((part) => typeof part.text === 'string' ? part.text : '').join('')).join('\n')
    // Preserve the ordinary complete response. When completion omits content or
    // includes commentary, provide a normalized final-only body to every caller.
    const originalOutput = Array.isArray(response.output) ? response.output : []
    const excludedOutput = originalOutput.some((item) => item.type && item.type !== 'message'
      || item.role && item.role !== 'assistant'
      || item.phase && item.phase !== 'final_answer')
      || (originalOutput.length > 0 && originalOutput.length !== output.length)
    return !excludedOutput && originalText.trim() === text.trim() ? response : { ...response, output, output_text: text }
  }
  return { consume, complete }
}

async function readCompletedResponse(response, { signal, onProgress }) {
  const requestId = response.headers.get('x-request-id') || response.headers.get('openai-request-id')
  if (!response.body || typeof response.body.getReader !== 'function') {
    throw streamError('CHATGPT_STREAM_INVALID', 'ChatGPT 未返回有效的生成数据，请稍后重试。', requestId)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const accumulator = createOutputAccumulator(requestId)
  let pending = ''
  let completedResponse
  let ended = false
  const cancel = () => {
    try { Promise.resolve(reader.cancel()).catch(() => {}) } catch { /* The stream may already be closed. */ }
  }
  const consume = (frame) => {
    let eventName = ''
    const data = []
    for (const line of frame.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/)) {
      if (line.startsWith(':')) continue
      const separator = line.indexOf(':')
      const field = separator < 0 ? line : line.slice(0, separator)
      let value = separator < 0 ? '' : line.slice(separator + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'event') eventName = value
      if (field === 'data') data.push(value)
    }
    const raw = data.join('\n').trim()
    if (!raw) return
    if (raw === '[DONE]') {
      throw streamError('CHATGPT_STREAM_INTERRUPTED', 'ChatGPT 连接已结束，但没有确认生成完成；本次未完成内容不会作为正式结果。', requestId)
    }
    let event
    try { event = JSON.parse(raw) } catch {
      throw streamError('CHATGPT_STREAM_INVALID', 'ChatGPT 返回的生成数据无法解析，请稍后重试。', requestId)
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      throw streamError('CHATGPT_STREAM_INVALID', 'ChatGPT 返回的生成数据格式异常，请稍后重试。', requestId)
    }
    const type = event.type || eventName
    accumulator.consume({ ...event, type })
    if (type === 'response.failed' || type === 'error' || event.error) {
      const error = providerError(event, response.status, requestId)
      // An opened stream may already have consumed plan usage. Never replay it
      // automatically, even when its terminal error is normally temporary.
      error.httpRetryExhausted = true
      throw error
    }
    if (type === 'response.incomplete') {
      throw streamError('CHATGPT_RESPONSE_INCOMPLETE', 'ChatGPT 提前结束了生成，未完成内容不会作为正式结果，请稍后重试。', requestId, {
        responseBody: event,
        incompleteReason: event.response && event.response.incomplete_details && event.response.incomplete_details.reason
      })
    }
    if (type === 'response.completed') {
      if (!event.response || typeof event.response !== 'object' || Array.isArray(event.response) || event.response.status !== 'completed' || event.response.error) {
        throw streamError('CHATGPT_STREAM_INVALID', 'ChatGPT 没有返回有效的完成结果，请稍后重试。', requestId)
      }
      completedResponse = accumulator.complete(event.response)
    }
    if (typeof onProgress === 'function') onProgress({ ...event, type })
  }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    while (!completedResponse) {
      throwIfAborted(signal)
      const chunk = await reader.read()
      throwIfAborted(signal)
      pending += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true })
      let boundary
      while ((boundary = /\r\n\r\n|\n\n|\r\r/.exec(pending))) {
        const frame = pending.slice(0, boundary.index)
        pending = pending.slice(boundary.index + boundary[0].length)
        consume(frame)
        if (completedResponse) break
      }
      if (pending.length > 16 * 1024 * 1024) {
        throw streamError('CHATGPT_STREAM_INVALID', 'ChatGPT 返回的数据异常，请稍后重试。', requestId)
      }
      if (chunk.done) {
        ended = true
        if (!completedResponse && pending.trim()) consume(pending)
        break
      }
    }
    if (!completedResponse) {
      throw streamError('CHATGPT_STREAM_INTERRUPTED', 'ChatGPT 连接中途断开，未完成内容不会作为正式结果，请重试未完成的学生。', requestId)
    }
    return completedResponse
  } catch (error) {
    throwIfAborted(signal)
    if (error && (error.name === 'AbortError' || String(error.code || '').startsWith('CHATGPT_'))) throw error
    throw streamError('CHATGPT_STREAM_INTERRUPTED', 'ChatGPT 连接中途断开，未完成内容不会作为正式结果，请重试未完成的学生。', requestId, { cause: error })
  } finally {
    signal?.removeEventListener('abort', cancel)
    if (!ended) cancel()
    reader.releaseLock()
  }
}

function createChatGPTInference({ auth, fetchImpl = global.fetch, retryDelayMs = 700 } = {}) {
  if (!auth || typeof auth.getAccessToken !== 'function') throw new TypeError('ChatGPT inference requires an auth manager')
  if (typeof fetchImpl !== 'function') throw new TypeError('ChatGPT inference requires fetch')

  async function request({ model, instructions, input, textFormat, signal, onProgress } = {}) {
    throwIfAborted(signal)
    if (!Array.isArray(input) || !input.length || input.some((item) => !item || typeof item !== 'object' || Array.isArray(item) || item.role === 'system')) {
      throw inferenceError('ChatGPT 生成请求格式不正确，请重新提交。', { code: 'CHATGPT_INPUT_INVALID', nonRetryable: true })
    }
    if (instructions !== undefined && typeof instructions !== 'string') {
      throw inferenceError('ChatGPT 生成说明格式不正确，请重新提交。', { code: 'CHATGPT_INPUT_INVALID', nonRetryable: true })
    }
    if (textFormat !== undefined && (!textFormat || typeof textFormat !== 'object' || Array.isArray(textFormat))) {
      throw inferenceError('ChatGPT 输出格式不正确，请重新提交。', { code: 'CHATGPT_INPUT_INVALID', nonRetryable: true })
    }
    if (!model && typeof auth.listModels === 'function') {
      const catalog = await auth.listModels()
      const models = Array.isArray(catalog) ? catalog : catalog && catalog.models
      const first = Array.isArray(models) && models.find((item) => item && item.slug && (item.visibility === undefined || item.visibility === 'list'))
      model = first && first.slug
    }
    if (typeof model !== 'string' || !model.trim()) {
      throw inferenceError('当前 ChatGPT 账号没有可用模型，请在连接设置中刷新模型列表。', { code: 'CHATGPT_MODEL_UNAVAILABLE', nonRetryable: true })
    }
    // Build an allowlist rather than spreading caller options: API-key-only
    // fields, billing fallbacks, and provider URLs cannot enter this request.
    const body = { model, input, store: false, stream: true }
    if (instructions !== undefined) body.instructions = instructions
    if (textFormat !== undefined) body.text = { format: textFormat }
    const serializedBody = JSON.stringify(body)
    for (let attempt = 0; attempt < 2; attempt++) {
      throwIfAborted(signal)
      const accessToken = await auth.getAccessToken()
      if (typeof accessToken !== 'string' || !accessToken) {
        throw inferenceError('请先连接 ChatGPT 并允许使用会员额度。', { code: 'CHATGPT_NOT_CONNECTED', nonRetryable: true })
      }
      let response
      try {
        response = await fetchImpl(RESPONSES_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
          body: serializedBody,
          signal,
          redirect: 'error'
        })
      } catch (cause) {
        throwIfAborted(signal)
        if (cause && cause.name === 'AbortError') throw cause
        // A lost connection before headers does not prove the request was not
        // accepted. Do not replay a possibly billable generation automatically.
        throw inferenceError('ChatGPT 连接中断；为避免重复消耗额度，未自动重新提交，请检查网络后重试。', {
          code: 'CHATGPT_NETWORK_ERROR', cause, retryable: true, transient: true, httpRetryExhausted: true
        })
      }
      throwIfAborted(signal)
      if (!response.ok) {
        let raw
        let bodyReadError
        try { raw = await response.text() } catch (cause) {
          throwIfAborted(signal)
          raw = ''
          bodyReadError = cause
        }
        let parsed
        try { parsed = JSON.parse(raw) } catch { parsed = raw }
        const error = providerError(parsed, response.status, response.headers.get('x-request-id') || response.headers.get('openai-request-id'))
        if (bodyReadError) error.cause = bodyReadError
        if (error.transient && attempt === 0) {
          await delay(retryDelayMs, undefined, { signal })
          continue
        }
        error.httpRetryExhausted = true
        throw error
      }
      return readCompletedResponse(response, { signal, onProgress })
    }
  }

  return { request }
}

module.exports = { createChatGPTInference }
