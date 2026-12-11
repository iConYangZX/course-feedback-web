'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { AsyncLocalStorage } = require('node:async_hooks')
const { createChatGPTInference } = require('../lib/chatgpt-inference')
const { createCoursewareSummary } = require('../lib/courseware-summary')
const { AIResultCache } = require('../lib/ai-result-cache')
const { normalizeAIProviderError } = require('../lib/ai-provider-error')

const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')
const names = ['requestChatGPTBody', 'requestTeachingTextAI', 'requestOpenAIText', 'extractAIContentText',
  'extractAIResponseText', 'prepareFeedbackCourseware', 'getCoursewareVisionImages',
  'activeGenerationContext', 'throwIfGenerationStopped', 'combineGenerationSignal', 'runWithGenerationContext']
const declarations = names.map(name => source.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm'))[0]).join('\n')

function load(fetchImpl) {
  const dependencies = { ...require('../lib/courseware-evidence'),
    generationContext: new AsyncLocalStorage(),
    FEEDBACK_BATCH_SIZE: Number(source.match(/^const FEEDBACK_BATCH_SIZE = (\d+)$/m)[1]),
    PERSONAL_MODE: true, personalEpoch: 1, personalAbort: new AbortController(),
    chatGPTInference: createChatGPTInference({ auth: { getAccessToken: async () => 'synthetic' }, fetchImpl }),
    createCoursewareSummary, coursewareSummaryCache: new AIResultCache(), crypto, normalizeAIProviderError
  }
  return new Function(...Object.keys(dependencies), `${declarations}; return prepareFeedbackCourseware`)(...Object.values(dependencies))
}

test('three image chunks retain streamed chapter facts when the completion output is empty', async () => {
  let calls = 0
  const prepare = load(async (url, options) => {
    calls++
    const body = JSON.parse(options.body)
    assert.equal(url, 'https://api.openai.com/v1/responses')
    const content = body.input[0].content
    assert.equal(content.filter(part => part.type === 'input_image').length, 6)
    const pages = content.filter(part => part.type === 'input_image').map(part => part.image_url.split(',')[1])
    const summary = `第04讲 直线综合，覆盖 ${pages.join('、')} 页，直线斜率与位置关系。`
    const item = { id: `msg_${calls}`, type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [{ type: 'output_text', text: summary }] }
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: item.id, delta: summary },
      { type: 'response.output_text.done', output_index: 0, content_index: 0, item_id: item.id, text: summary },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { status: 'completed', output: [] } }
    ]
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  })
  const pages = Array.from({ length: 18 }, (_, index) => index + 85)
  const material = { name: '合成章节.pdf', selectedPdfPages: pages, extractedText: '',
    visionImages: pages.map(pageNumber => ({ pageNumber, name: `page-${pageNumber}.jpg`, dataUrl: `data:image/jpeg;base64,${pageNumber}` })) }
  const config = { provider: 'chatgpt', model: 'synthetic-model', personalEpoch: 1 }
  const lesson = { selectedCoursewareLecture: { title: '第04讲 直线综合', startPage: 85, endPage: 102 }, selectedPdfPages: pages }
  const result = await prepare(material, config, lesson, 'synthetic-owner')
  assert.equal(calls, 3, 'each successful chunk is requested exactly once')
  assert.equal(result.summaryStats.coveredImageCount, 18)
  assert.equal(result.summaryStats.retryCount, 0)
  for (const page of pages) assert.ok(result.extractedText.includes(String(page)))
  assert.equal((result.extractedText.match(/直线斜率与位置关系/g) || []).length, 3, 'done snapshots do not duplicate streamed text')
  const cached = await prepare(material, config, lesson, 'synthetic-owner')
  assert.equal(calls, 3, 'roster retries can reuse the successful chapter analysis')
  assert.equal(cached.extractedText, result.extractedText)
})
