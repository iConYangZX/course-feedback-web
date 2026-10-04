'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {
  isCompactFeedbackEligible, buildCompactFeedbackInstructions,
  getCompactFeedbackSchema, expandCompactFeedbackResponse
} = require('../lib/compact-feedback')

// Use the actual browser template so future edits cannot silently enable a
// template that the server-side assembler does not understand.
const appSource = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8')
const templateExpression = appSource.match(/const DEFAULT_TEMPLATE = (\[[\s\S]*?\]\.join\('\\n'\))/)[1]
const defaultTemplate = new Function(`return ${templateExpression}`)()

function payload(overrides = {}) {
  return {
    template: defaultTemplate,
    feedbackScope: 'individual',
    students: [{ id: 's1', name: '小明', performance: '表现良好' }],
    ...overrides
  }
}

function item(overrides = {}) {
  return {
    studentId: 's1', name: '小明',
    templateFields: {
      courseContent: '本节课学习分数的基本性质。',
      courseKnowledgePoint: '1、分子分母同乘相同的非零数\n2、约分\n3、通分',
      performanceText: '小明能运用分数的基本性质完成约分，讲解时较为主动，建议继续练习通分。',
      personalizedRemark: '讲解主动',
      learningSuggestion: '继续练习通分。',
      subject: '数学'
    },
    ...overrides
  }
}

test('only the exact browser default and individual scope without extra instructions are eligible', () => {
  assert.equal(isCompactFeedbackEligible(payload()), true)
  for (const overrides of [
    { template: `${defaultTemplate}\n` }, { template: defaultTemplate.replace('300', '200') },
    { template: '{{学生姓名}}：{{课堂表现}}' }, { template: '' },
    { feedbackScope: 'class' }, { feedbackScope: undefined },
    { generationInstruction: '增加课后作业段落' }
  ]) assert.equal(isCompactFeedbackEligible(payload(overrides)), false)
  assert.equal(isCompactFeedbackEligible(null), false)
})

test('custom templates and class feedback remain the identical response object', () => {
  const parsed = { feedbacks: [item({ feedback: '自定义正文，勿改。' })] }
  for (const overrides of [{ template: '原样 {{课堂表现}}' }, { feedbackScope: 'class' }, { generationInstruction: '多写一段' }]) {
    assert.equal(expandCompactFeedbackResponse(parsed, payload(overrides)), parsed)
  }
})

test('schema requests all report fields once and does not request duplicate feedback prose', () => {
  const schema = getCompactFeedbackSchema()
  const entry = schema.properties.feedbacks.items
  assert.deepEqual(entry.required, ['studentId', 'name', 'templateFields'])
  assert.equal(entry.properties.feedback, undefined)
  assert.equal(entry.properties.templateFields.required.length, 6)
  assert.match(buildCompactFeedbackInstructions(), /约 300 字/)
  entry.required.push('mutated')
  assert.equal(getCompactFeedbackSchema().properties.feedbacks.items.required.length, 3)
})

test('assembles exact default headings and preserves all six fields without changing the model response', () => {
  const parsed = { feedbacks: [item()] }
  const before = structuredClone(parsed)
  const expanded = expandCompactFeedbackResponse(parsed, payload()).feedbacks[0]
  assert.equal(expanded.feedback, [
    '家长您好，本次课程反馈如下：', '【课堂内容】', parsed.feedbacks[0].templateFields.courseContent,
    '【学习重点】', parsed.feedbacks[0].templateFields.courseKnowledgePoint,
    '【课堂表现】', parsed.feedbacks[0].templateFields.performanceText
  ].join('\n'))
  assert.deepEqual(expanded.templateFields, parsed.feedbacks[0].templateFields)
  assert.deepEqual(parsed, before)
})

test('incomplete fields remain missing even if an upstream response includes plausible prose', () => {
  for (const key of Object.keys(item().templateFields)) {
    const broken = item({ feedback: '不能当成成功。' })
    delete broken.templateFields[key]
    assert.equal(expandCompactFeedbackResponse({ feedbacks: [broken] }, payload()).feedbacks[0].feedback, '')
  }
  for (const key of ['courseContent', 'courseKnowledgePoint', 'performanceText']) {
    const broken = item()
    broken.templateFields[key] = ' '
    assert.equal(expandCompactFeedbackResponse({ feedbacks: [broken] }, payload()).feedbacks[0].feedback, '')
  }
})

test('mixed valid and invalid students retain real completed entries for partial recovery', () => {
  const second = { id: 's2', name: '小红' }
  const p = payload({ students: [...payload().students, second] })
  const output = expandCompactFeedbackResponse({ feedbacks: [item(), item({ studentId: 's2', name: '小明' }), null] }, p)
  assert.ok(output.feedbacks[0].feedback)
  assert.equal(output.feedbacks[1].feedback, '')
  assert.equal(output.feedbacks[2].feedback, '')
  assert.equal(output.feedbacks.length, 3)
  const wrongId = expandCompactFeedbackResponse({ feedbacks: [item({ studentId: 'foreign' })] }, p)
  assert.equal(wrongId.feedbacks[0].feedback, '')
})

test('genuine zero and fractional scores are preserved in both text and image report fields', () => {
  for (const score of [0, 87.5]) {
    const p = payload({ exitTest: { mode: 'score', totalScore: 120, students: [{ id: 's1', name: '小明', score }] } })
    const result = expandCompactFeedbackResponse({ feedbacks: [item()] }, p).feedbacks[0]
    assert.ok(result.feedback.includes(`出门测成绩为${score}/120。`))
    assert.ok(result.templateFields.performanceText.includes(`出门测成绩为${score}/120。`))
  }
})

test('absent records take priority over stale scores and grades remain grades', () => {
  const absent = payload({
    students: [{ id: 's1', name: '小明', exitTestScore: '0/100' }],
    exitTest: { mode: 'score', totalScore: 100, students: [{ id: 's1', name: '小明', absent: true, score: 0 }] }
  })
  const result = expandCompactFeedbackResponse({ feedbacks: [item()] }, absent).feedbacks[0]
  assert.match(result.feedback, /本次出门测请假，成绩不计入班级统计/)
  assert.doesNotMatch(result.feedback, /0\/100/)
  const graded = payload({ exitTest: { mode: 'grade', students: [{ id: 's1', name: '小明', grade: 'B' }] } })
  assert.match(expandCompactFeedbackResponse({ feedbacks: [item()] }, graded).feedbacks[0].feedback, /出门测等级为B。/)
})

test('uses exact student identity for scores and never borrows an explicitly different ID', () => {
  const p = payload({ exitTest: { mode: 'score', totalScore: 100, students: [
    { id: 's2', name: '小明', score: 10 }, { id: 's1', name: '小明', score: 90 }
  ] } })
  const result = expandCompactFeedbackResponse({ feedbacks: [item()] }, p).feedbacks[0]
  assert.match(result.feedback, /90\/100/)
  assert.doesNotMatch(result.feedback, /10\/100/)
  p.exitTest.students = [{ id: 's2', name: '小明', score: 10 }]
  assert.doesNotMatch(expandCompactFeedbackResponse({ feedbacks: [item()] }, p).feedbacks[0].feedback, /出门测/)
})

test('supports legacy name-only scores only when unambiguous and does not invent absent scores', () => {
  const p = payload({ exitTest: { mode: 'score', students: [{ name: '小明', score: 88 }] } })
  assert.match(expandCompactFeedbackResponse({ feedbacks: [item()] }, p).feedbacks[0].feedback, /88\/100/)
  p.exitTest.students.push({ name: '小明', score: 99 })
  assert.doesNotMatch(expandCompactFeedbackResponse({ feedbacks: [item()] }, p).feedbacks[0].feedback, /出门测/)
  p.exitTest.students = [{ name: '小明', score: '' }]
  assert.doesNotMatch(expandCompactFeedbackResponse({ feedbacks: [item()] }, p).feedbacks[0].feedback, /出门测/)
  for (const score of ['   ', false, null]) {
    p.exitTest.students = [{ name: '小明', score }]
    assert.doesNotMatch(expandCompactFeedbackResponse({ feedbacks: [item()] }, p).feedbacks[0].feedback, /出门测/)
  }
  p.exitTest.students = [{ name: '小明', score: 99 }]
  p.students.push({ id: 's2', name: '小明' })
  assert.doesNotMatch(expandCompactFeedbackResponse({ feedbacks: [item()] }, p).feedbacks[0].feedback, /出门测/)
})

test('supports student-local score text without duplicating a previously assembled sentence', () => {
  const p = payload({ students: [{ id: 's1', name: '小明', exitTestScore: '95/100' }] })
  const expanded = expandCompactFeedbackResponse({ feedbacks: [item()] }, p)
  assert.match(expanded.feedbacks[0].feedback, /出门测成绩为95\/100。/)
  assert.deepEqual(expandCompactFeedbackResponse(expanded, p), expanded)
  p.students[0].exitTestScore = '请假'
  assert.match(expandCompactFeedbackResponse({ feedbacks: [item()] }, p).feedbacks[0].feedback, /出门测请假/)
})

test('model output avoids substantial duplicate prose without reducing the final report', () => {
  const longItem = item()
  longItem.templateFields.performanceText = '小明能够说明分数约分的依据，也能解释分母不为零这一条件，建议整理错题并在通分后检查结果。'.repeat(6)
  const compact = { feedbacks: [longItem] }
  const expanded = expandCompactFeedbackResponse(compact, payload())
  assert.ok(JSON.stringify(compact).length < JSON.stringify(expanded).length * 0.7)
  assert.ok(expanded.feedbacks[0].feedback.includes(longItem.templateFields.performanceText))
  assert.deepEqual(expanded.feedbacks[0].templateFields, longItem.templateFields)
})

function productionFunctions(names, extraDependencies = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')
  const dependencies = {
    ...require('../lib/compact-feedback'),
    ...require('../lib/ai-provider-error'),
    ...extraDependencies
  }
  const declarations = [...source.matchAll(/^((?:async )?function (\w+)\([^\n]*\) \{[\s\S]*?^\})/gm)]
    .filter((match) => !Object.hasOwn(dependencies, match[2]))
    .map((match) => match[1]).join('\n')
  return new Function(...Object.keys(dependencies), `${declarations}; return { ${names.join(',')} }`)(...Object.values(dependencies))
}

test('production Chat and Responses prompts replace duplicate-body instructions for the default only', () => {
  const api = productionFunctions(['buildPlainPrompt', 'buildUserContent'])
  const p = payload({ lessonTitle: '分数性质', courseNote: '保留教师补充事实', homework: '第 4 题' })
  for (const prompt of [api.buildPlainPrompt(p, null), api.buildUserContent(p, null)[0].text]) {
    assert.match(prompt, /不要重复生成 feedback 正文/)
    assert.doesNotMatch(prompt, /"feedback":|每项包含 studentId、name、feedback|feedback 必须先套用老师模板/)
    assert.match(prompt, /保留教师补充事实/)
    assert.match(prompt, /第 4 题/)
    assert.match(prompt, /templateFields.performanceText.*performance/)
  }
  p.template = '{{学生姓名}}：{{课堂表现}}'
  assert.match(api.buildPlainPrompt(p, null), /"feedback":/)
  assert.match(api.buildUserContent(p, null)[0].text, /每项包含 studentId、name、feedback/)
})

test('production Responses schema and parser use compact fields without changing budgets or custom results', async () => {
  const calls = []
  const api = productionFunctions(['requestOpenAI', 'parseFeedbackResponse'], {
    readAIResponseText: (response) => response.text(),
    fetchAI: async (url, options) => {
      const body = JSON.parse(options.body)
      calls.push(body)
      return new Response(JSON.stringify({ status: 'completed', output_text: JSON.stringify({ feedbacks: [item()] }) }), {
        headers: { 'content-type': 'application/json' }
      })
    }
  })
  const p = payload()
  const config = { model: 'unchanged-model', apiKey: 'synthetic', baseUrl: 'https://synthetic.invalid/v1' }
  const response = await api.requestOpenAI(p, null, config, { maxOutputTokens: 16000 })
  assert.deepEqual(calls[0].text.format.schema.properties.feedbacks.items.required, ['studentId', 'name', 'templateFields'])
  assert.equal(calls[0].model, 'unchanged-model')
  assert.equal(calls[0].max_output_tokens, 16000)
  assert.equal(calls[0].stream, true)
  assert.match(api.parseFeedbackResponse(response, 'openai', p).feedbacks[0].feedback, /【课堂内容】/)
  const custom = payload({ template: '老师自定义格式' })
  await api.requestOpenAI(custom, null, config)
  assert.ok(calls[1].text.format.schema.properties.feedbacks.items.required.includes('feedback'))
  const customResult = { feedbacks: [item({ feedback: '原样保留的老师自定义正文' })] }
  assert.deepEqual(api.parseFeedbackResponse({ output_text: JSON.stringify(customResult) }, 'openai', custom), customResult)
  const incomplete = item()
  delete incomplete.templateFields.performanceText
  assert.throws(() => api.parseFeedbackResponse({ output_text: JSON.stringify({ feedbacks: [incomplete] }) }, 'openai', p),
    (error) => error.code === 'AI_FEEDBACK_INCOMPLETE')
})

test('production batch passes compact payload into parsing and only retries the incomplete student', async () => {
  const calls = []
  const p = payload({ students: [{ id: 's1', name: '小明' }, { id: 's2', name: '小红' }] })
  const api = productionFunctions(['requestFeedbackBatch'], {
    requestAI: async (batch) => {
      calls.push(batch.students.map((student) => student.id))
      const feedbacks = batch.students.map((student) => item({ studentId: student.id, name: student.name }))
      if (calls.length === 1) delete feedbacks[1].templateFields.courseContent
      return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ feedbacks }) } }] }
    }
  })
  const results = await api.requestFeedbackBatch(p, null, { provider: 'custom' })
  assert.deepEqual(calls, [['s1', 's2'], ['s2']])
  assert.equal(results.length, 2)
  assert.ok(results.every((result) => result.feedback.includes('【课堂表现】')))
})
