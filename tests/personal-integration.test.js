'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { AsyncLocalStorage } = require('node:async_hooks')
const express = require('express')
const { installPersonalRoutes } = require('../lib/personal-routes')

test('every personal AI entry preserves Responses text/image inputs and bypasses API-key transport', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')
  const names = ['requestChatGPTBody', 'requestOpenAIText', 'requestOpenAIPaperAnalysis', 'requestOpenAIPaperScoreRecognition', 'requestOpenAI',
    'activeGenerationContext', 'throwIfGenerationStopped', 'combineGenerationSignal']
  const functions = [...source.matchAll(/^((?:async )?function (\w+)\([^\n]*\) \{[\s\S]*?^\})/gm)]
    .filter(match => names.includes(match[2])).map(match => match[1]).join('\n')
  const image = { type: 'input_image', image_url: 'data:image/png;base64,c3ludGhldGlj' }
  const calls = []
  const dependencies = {
    generationContext: new AsyncLocalStorage(),
    PERSONAL_MODE: true, personalEpoch: 5, personalAbort: new AbortController(),
    chatGPTInference: { request: async body => { calls.push(body); return { output_text: '结果' } } },
    extractAIResponseText: value => value.output_text,
    fetchAI: () => { throw new Error('Paid API transport must not be reached') },
    hasCoursewareVisionImages: value => Boolean(value?.visionImages?.length),
    buildSystemPrompt: () => '反馈', buildUserContent: () => [{ type: 'input_text', text: '第04讲 直线综合' }, image],
    isCompactFeedbackEligible: () => false,
    buildPaperAnalysisSystemPrompt: () => '试卷分析', buildPaperAnalysisContent: () => [image], getPaperAnalysisJsonSchema: () => ({ type: 'object' }),
    buildPaperScoreRecognitionSystemPrompt: () => '成绩识别', buildPaperScoreRecognitionContent: () => [image], getPaperScoreRecognitionJsonSchema: () => ({ type: 'object' })
  }
  const api = new Function(...Object.keys(dependencies), `${functions}; return {${names.join(',')}}`)(...Object.values(dependencies))
  const config = { provider: 'chatgpt', model: 'account-visible-model', personalEpoch: 5 }
  await api.requestOpenAIText('摘要', config)
  await api.requestOpenAIText('图片摘要', config, { images: [{ dataUrl: image.image_url }] })
  await api.requestOpenAIPaperAnalysis({}, {}, config)
  await api.requestOpenAIPaperScoreRecognition({}, {}, config)
  const courseware = { visionImages: [{}] }
  await api.requestOpenAI({}, courseware, config)
  assert.equal(calls.length, 5)
  assert.ok(calls.every(body => Array.isArray(body.input) && body.model === config.model))
  assert.equal(calls[0].input[0].content[0].text, '摘要')
  assert.equal(calls[1].input[0].content.find(part => part.type === 'input_image').image_url, image.image_url)
  assert.deepEqual(calls[4].input[0].content[1], image)
  assert.equal(courseware.imageSendSucceeded, true)
  assert.ok(calls.every(body => !('max_output_tokens' in body) && !('temperature' in body)))
  await assert.rejects(api.requestOpenAIText('拒绝旧连接', { ...config, personalEpoch: 4 }), { code: 'CHATGPT_CONNECTION_CHANGED' })
})

test('personal server blocks unconnected AI and cross-origin requests before processing files', async t => {
  const app = express()
  app.use(express.json())
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const origin = `http://127.0.0.1:${server.address().port}`
  let authorized = false
  let runs = 0
  let clears = 0
  let picked = ''
  const auth = {
    getStatus: async () => ({ connected: authorized, planEnabled: authorized, model: authorized ? 'visible' : '', models: [] }),
    getAccessToken: async () => { if (!authorized) throw Object.assign(new Error('请先连接 ChatGPT'), { status: 401 }); return 'fake-private-token' },
    listModels: async () => [{ slug: 'visible', display_name: '账号模型' }],
    startAuthorization: async () => 'https://auth.openai.com/api/accounts/authorize?state=synthetic',
    handleCallback: async () => { authorized = true },
    logout: async () => { authorized = false; return { connected: false } },
    selectModel: async () => {}
  }
  installPersonalRoutes(app, { auth, origin, onConnectionChange: () => clears++, onModel: model => { picked = model } })
  app.post('/api/generate-feedback', (req, res) => { runs++; res.json({ ok: true }) })
  let response = await fetch(`${origin}/api/generate-feedback`, { method: 'POST' })
  assert.equal(response.status, 401)
  assert.equal(runs, 0)
  response = await fetch(`${origin}/api/chatgpt/status`, { headers: { Origin: 'https://other.example' } })
  assert.equal(response.status, 403)
  const hostStatus = await new Promise((resolve, reject) => {
    http.get(`${origin}/api/chatgpt/status`, { headers: { Host: 'other.example' } }, reply => {
      reply.resume()
      reply.on('end', () => resolve(reply.statusCode))
    }).on('error', reject)
  })
  assert.equal(hostStatus, 403)
  response = await fetch(`${origin}/api/chatgpt/login`, { redirect: 'manual' })
  assert.equal(response.status, 302)
  assert.ok(response.headers.get('location').startsWith('https://auth.openai.com/'))
  authorized = true
  response = await fetch(`${origin}/api/generate-feedback`, { method: 'POST', headers: { Origin: origin } })
  assert.equal(response.status, 200)
  assert.equal(picked, 'visible')
  assert.equal(runs, 1)
  response = await fetch(`${origin}/api/chatgpt/logout`, { method: 'POST' })
  assert.equal((await response.json()).connected, false)
  assert.equal(clears, 1)
  assert.equal(picked, '')
})
