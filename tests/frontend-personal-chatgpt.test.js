const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8')

function node() {
  const classes = new Set()
  return {
    value: '', textContent: '', innerHTML: '', disabled: false, dataset: {},
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name) },
      contains: (name) => classes.has(name)
    },
    scrollIntoView() { this.scrolled = true },
    focus() { this.focused = true },
    setAttribute() {}, addEventListener() {}
  }
}

const response = (data, status = 200) => ({
  ok: status < 400, status,
  json: async () => data,
  text: async () => JSON.stringify(data)
})

function harness() {
  const nodes = new Map()
  const notices = []
  const replacements = []
  const document = {
    addEventListener() {},
    querySelector(selector) {
      if (!nodes.has(selector)) nodes.set(selector, node())
      return nodes.get(selector)
    },
    querySelectorAll: () => []
  }
  const window = {
    location: { href: 'http://127.0.0.1:3000/' },
    history: { replaceState: (...args) => replacements.push(args[2]) },
    setTimeout() {}
  }
  const context = vm.createContext({ document, window, URL, console, TypeError })
  vm.runInContext(source, context)
  context.bindElements()
  context.showToast = (message) => notices.push(message)
  context.checkServer = async () => {}
  const { state, els } = vm.runInContext('({ state, els })', context)
  return { context, state, els, notices, replacements, window, document }
}

function ready(h) {
  h.state.personalMode = true
  Object.assign(h.state.chatgpt, {
    connected: true, planEnabled: true, needsSignIn: false,
    email: 'teacher@example.test', model: 'model-a',
    models: [{ slug: 'model-a', display_name: 'Model A' }, { slug: 'model-b', display_name: 'Model B' }]
  })
}

test('only explicit personal configuration replaces the API key panel with account connection', async () => {
  const h = harness()
  const calls = []
  h.context.fetch = async (url) => {
    calls.push(url)
    if (url === '/api/config') return response({ personalMode: true, provider: 'chatgpt' })
    if (url === '/api/chatgpt/status') return response({ connected: false, planEnabled: false, needsSignIn: true })
    throw new Error(`Unexpected request ${url}`)
  }
  await h.context.loadAIConfig()
  assert.deepEqual(calls, ['/api/config', '/api/chatgpt/status'])
  assert.equal(h.state.personalMode, true)
  assert.equal(h.els.configPanel.classList.contains('hidden'), true)
  assert.equal(h.els.personalBanner.classList.contains('hidden'), false)
  assert.equal(h.els.chatgptPanel.classList.contains('hidden'), false)
  assert.equal(h.els.chatgptModelSelect.disabled, true)
  assert.match(h.els.chatgptMessage.textContent, /登录 ChatGPT/)
  assert.equal(h.document.title, '教学系统 · 个人版')
  const count = calls.length
  await h.context.saveAIConfig()
  assert.equal(calls.length, count, 'personal mode never submits API credentials')
})

test('existing nonpersonal configuration keeps its original editable model configuration', async () => {
  const h = harness()
  h.context.fetch = async (url) => {
    assert.equal(url, '/api/config')
    return response({ provider: 'custom', model: 'existing-model', baseUrl: 'https://example.test/v1', hasApiKey: true })
  }
  await h.context.loadAIConfig()
  assert.equal(h.state.personalMode, false)
  assert.equal(h.els.configPanel.classList.contains('hidden'), false)
  assert.equal(h.els.personalBanner.classList.contains('hidden'), true)
  assert.equal(h.els.chatgptPanel.classList.contains('hidden'), true)
  assert.equal(h.els.configModelInput.value, 'existing-model')
})

test('disconnected and unenabled accounts cannot issue any shared AI request or start PDF preparation', async () => {
  const h = harness()
  h.state.personalMode = true
  let requests = 0
  h.context.fetch = async () => { requests += 1; return response({ demo: true }) }
  h.context.buildGeneratePayload = () => { throw new Error('Must not prepare a generation before sign-in') }
  for (const route of ['/api/generate-feedback', '/api/teaching-data/paper-analysis', '/api/teaching-data/ai-analysis', '/api/rearrange/recognize']) {
    await assert.rejects(h.context.requestAiJson(route, {}, '生成失败'), /登录 ChatGPT/)
  }
  await h.context.generateFeedback()
  assert.equal(h.els.chatgptLoginLink.focused, true)
  Object.assign(h.state.chatgpt, { connected: true, needsSignIn: false, planEnabled: false })
  await assert.rejects(h.context.requestAiJson('/api/generate-feedback', {}, '生成失败'), /用量与使用设置/)
  h.context.renderChatGPTConnection()
  assert.equal(h.els.chatgptLoginLink.focused, true)
  assert.equal(h.els.chatgptLoginLink.classList.contains('hidden'), false)
  assert.equal(h.els.chatgptLoginLink.href, '/api/chatgpt/login?consent=true')
  assert.equal(h.els.chatgptLoginLink.textContent, '重新授权 ChatGPT')
  assert.equal(requests, 0)
})

test('connected eligible account sends the real AI request unchanged', async () => {
  const h = harness()
  ready(h)
  const options = { method: 'POST', body: 'real-input' }
  h.context.fetch = async (url, received) => {
    assert.equal(url, '/api/generate-feedback')
    assert.equal(received, options)
    return response({ feedbacks: [{ studentId: 'a', feedback: 'actual result' }] })
  }
  const { data } = await h.context.requestAiJson('/api/generate-feedback', options, '生成失败')
  assert.equal(data.feedbacks[0].feedback, 'actual result')
  h.context.renderChatGPTConnection()
  assert.equal(h.els.chatgptModelSelect.disabled, false)
  assert.match(h.els.chatgptConnectionState.textContent, /可使用/)
})

test('failed status refresh blocks new generation until a successful refresh confirms entitlement', async () => {
  const h = harness()
  ready(h)
  h.context.fetch = async () => { throw new Error('连接暂时中断') }
  await h.context.refreshChatGPTStatus()
  await assert.rejects(h.context.requestAiJson('/api/generate-feedback', {}, '生成失败'), /刷新连接状态/)
  h.context.fetch = async () => response({ connected: true, planEnabled: true, model: 'model-a', models: [{ slug: 'model-a' }] })
  await h.context.refreshChatGPTStatus()
  assert.equal(h.context.isPersonalChatGPTReady(), true)
})

test('model change sends only an advertised slug and restores selection after rejection', async () => {
  const h = harness()
  ready(h)
  let attempts = 0
  h.context.fetch = async (url, options) => {
    attempts += 1
    assert.equal(url, '/api/chatgpt/model')
    assert.deepEqual(JSON.parse(options.body), { model: 'model-b' })
    return response({ error: '该模型暂不可用' }, 400)
  }
  h.els.chatgptModelSelect.value = 'invented-model'
  await h.context.changeChatGPTModel()
  assert.equal(attempts, 0)
  h.els.chatgptModelSelect.value = 'model-b'
  await h.context.changeChatGPTModel()
  assert.equal(attempts, 1)
  assert.equal(h.state.chatgpt.model, 'model-a')
  assert.equal(h.els.chatgptModelSelect.value, 'model-a')
  assert.equal(h.els.chatgptModelSelect.disabled, false)
  assert.match(h.notices.at(-1), /暂不可用/)
})

test('logout preserves completed reports and stale in-flight status cannot reconnect the account', async () => {
  const h = harness()
  ready(h)
  const feedbacks = [{ studentId: 'saved', feedback: 'Keep this result' }]
  h.state.feedbacks = feedbacks
  h.els.courseNoteInput.value = 'Keep my lesson notes'
  let finishStatus
  h.context.fetch = async (url) => {
    if (url === '/api/chatgpt/status') return new Promise((resolve) => { finishStatus = resolve })
    assert.equal(url, '/api/chatgpt/logout')
    return response({ connected: false })
  }
  const pendingStatus = h.context.refreshChatGPTStatus()
  await h.context.disconnectChatGPT()
  finishStatus(response({ connected: true, planEnabled: true, needsSignIn: false }))
  await pendingStatus
  assert.equal(h.state.chatgpt.connected, false)
  assert.equal(h.state.feedbacks, feedbacks)
  assert.equal(h.els.courseNoteInput.value, 'Keep my lesson notes')
  await assert.rejects(h.context.requestAiJson('/api/generate-feedback', {}, '生成失败'), /登录 ChatGPT/)
})

test('login callback displays errors as text and removes authentication query parameters', () => {
  const h = harness()
  h.state.personalMode = true
  h.window.location.href = 'http://127.0.0.1:3000/?view=class&chatgpt=error&message=%3Cscript%3Etest%3C%2Fscript%3E#reports'
  h.context.showChatGPTLoginResult()
  assert.equal(h.els.chatgptMessage.textContent, '<script>test</script>')
  assert.equal(h.els.chatgptMessage.innerHTML, '')
  assert.deepEqual(h.replacements, ['/?view=class#reports'])
})

test('status refresh recovers an empty model list after an interrupted authorization callback', async () => {
  const h = harness()
  h.state.personalMode = true
  const calls = []
  h.context.fetch = async (url) => {
    calls.push(url)
    if (url === '/api/chatgpt/status') return response({ connected: true, planEnabled: true, model: '', models: [] })
    assert.equal(url, '/api/chatgpt/models')
    return response({ model: 'available-model', models: [{ slug: 'available-model', display_name: 'Available model' }] })
  }
  await h.context.refreshChatGPTStatus()
  assert.deepEqual(calls, ['/api/chatgpt/status', '/api/chatgpt/models'])
  assert.equal(h.state.chatgpt.model, 'available-model')
  assert.equal(h.els.chatgptModelSelect.value, 'available-model')
  assert.equal(h.els.chatgptModelSelect.disabled, false)
  assert.equal(h.context.isPersonalChatGPTReady(), true)
})

test('unavailable models remain an explicit connection failure without allowing demo generation', async () => {
  const h = harness()
  h.state.personalMode = true
  h.context.fetch = async (url) => url === '/api/chatgpt/status'
    ? response({ connected: true, planEnabled: true, model: '', models: [] })
    : response({ error: '模型列表暂时不可用' }, 503)
  await h.context.refreshChatGPTStatus()
  assert.equal(h.context.isPersonalChatGPTReady(), false)
  assert.match(h.els.chatgptMessage.textContent, /模型列表暂时不可用/)
  await assert.rejects(h.context.requestAiJson('/api/generate-feedback', {}, '生成失败'), /刷新连接状态/)
})

test('logout displays unconfirmed remote revocation warning persistently and preserves uploaded files', async () => {
  const h = harness()
  ready(h)
  const files = [{ name: 'original-course.pdf' }]
  const feedbacks = [{ studentId: 's1', feedback: 'saved report' }]
  h.state.coursewareFiles = files
  h.state.feedbacks = feedbacks
  const warning = '已退出本机登录，但未确认远程授权已撤销。可到 ChatGPT 设置中断开此应用。'
  h.context.fetch = async () => response({ ok: true, warning })
  await h.context.disconnectChatGPT()
  assert.ok(h.els.chatgptMessage.textContent.includes(warning))
  assert.ok(h.notices.at(-1).includes(warning))
  assert.equal(h.state.coursewareFiles, files)
  assert.equal(h.state.feedbacks, feedbacks)
  assert.equal(h.state.chatgpt.connected, false)
})

test('expired OAuth grant status replaces stale connection and exposes login with a readable error', async () => {
  const h = harness()
  ready(h)
  h.context.fetch = async () => response({
    connected: false, planEnabled: false, needsSignIn: true, model: '', models: [],
    error: { code: 'SIGN_IN_REQUIRED', message: 'ChatGPT 登录已失效，请重新连接。' }
  })
  await h.context.refreshChatGPTStatus()
  assert.equal(h.state.chatgpt.connected, false)
  assert.equal(h.els.chatgptLoginLink.classList.contains('hidden'), false)
  assert.equal(h.els.chatgptLoginLink.href, '/api/chatgpt/login')
  assert.match(h.els.chatgptMessage.textContent, /登录已失效/)
  assert.doesNotMatch(h.els.chatgptMessage.textContent, /object Object/)
  await assert.rejects(h.context.requestAiJson('/api/generate-feedback', {}, '生成失败'), /登录 ChatGPT/)
})
