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

function sharedResponse(feedbacks = [item()]) {
  const { courseContent, courseKnowledgePoint, subject } = item().templateFields
  return {
    sharedTemplateFields: { courseContent, courseKnowledgePoint, subject },
    feedbacks: feedbacks.map(({ templateFields, ...entry }) => ({
      ...entry,
      templateFields: Object.fromEntries(['performanceText', 'personalizedRemark', 'learningSuggestion']
        .map((name) => [name, templateFields[name]]))
    }))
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

test('strict schema shares only course fields and requests each student\'s three personal fields', () => {
  const schema = getCompactFeedbackSchema()
  const entry = schema.properties.feedbacks.items
  assert.deepEqual(schema.required, ['sharedTemplateFields', 'feedbacks'])
  assert.deepEqual(schema.properties.sharedTemplateFields.required, ['courseContent', 'courseKnowledgePoint', 'subject'])
  assert.deepEqual(Object.keys(schema.properties.sharedTemplateFields.properties), ['courseContent', 'courseKnowledgePoint', 'subject'])
  assert.deepEqual(entry.required, ['studentId', 'name', 'templateFields'])
  assert.equal(entry.properties.feedback, undefined)
  assert.deepEqual(entry.properties.templateFields.required, ['performanceText', 'personalizedRemark', 'learningSuggestion'])
  assert.deepEqual(Object.keys(entry.properties.templateFields.properties), ['performanceText', 'personalizedRemark', 'learningSuggestion'])
  for (const block of [schema, schema.properties.sharedTemplateFields, entry, entry.properties.templateFields]) {
    assert.equal(block.additionalProperties, false)
  }
  assert.match(buildCompactFeedbackInstructions(), /约 300 字/)
  assert.match(buildCompactFeedbackInstructions(), /每批只返回一次/)
  assert.match(buildCompactFeedbackInstructions(), /不得复制其他学生的段落/)
  assert.match(buildCompactFeedbackInstructions(), /performance、keywords、remark、personality、habit/)
  entry.required.push('mutated')
  schema.properties.sharedTemplateFields.required.push('mutated')
  entry.properties.templateFields.required.push('mutated')
  assert.equal(getCompactFeedbackSchema().properties.feedbacks.items.required.length, 3)
  assert.equal(getCompactFeedbackSchema().properties.sharedTemplateFields.required.length, 3)
  assert.equal(getCompactFeedbackSchema().properties.feedbacks.items.properties.templateFields.required.length, 3)
})

test('accepts the legacy six-field wire format and preserves all fields without changing the response', () => {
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

test('shared course fields expand to the identical six fields and default feedback as legacy results', () => {
  const parsed = sharedResponse()
  const before = structuredClone(parsed)
  const expanded = expandCompactFeedbackResponse(parsed, payload())
  const legacy = expandCompactFeedbackResponse({ feedbacks: [item()] }, payload())
  assert.deepEqual(expanded, legacy)
  assert.deepEqual(parsed, before)
  assert.deepEqual(expandCompactFeedbackResponse(expanded, payload()), expanded)
  const emptySubject = sharedResponse()
  emptySubject.sharedTemplateFields.subject = ''
  assert.ok(expandCompactFeedbackResponse(emptySubject, payload()).feedbacks[0].feedback)
})

for (const count of [2, 14, 20]) {
  test(`${count} students keep independent personal text while course fields are transmitted once`, () => {
    const students = Array.from({ length: count }, (_, index) => ({
      id: `s${index + 1}`, name: `学员${String(index + 1).padStart(2, '0')}`,
      performance: `老师给出的第${index + 1}项总体评价`,
      keywords: `个人观察${index + 1}`, remark: `独立备注${index + 1}`
    }))
    const feedbacks = students.map((student) => item({
      studentId: student.id, name: student.name,
      templateFields: {
        ...item().templateFields,
        performanceText: `${student.name}本节总体表现为“${student.performance}”。老师记录的关键词为“${student.keywords}”，备注为“${student.remark}”。`
          + '本节课围绕分数的基本性质展开，后续练习可先确认题目给定条件，再检查分子与分母是否使用了相同的非零因数。'
          + '建议在约分时保留必要过程，并在完成后比较化简前后的数值是否相等；练习通分时，可先观察分母之间的关系，再选择合适的公分母。'
          + '这些内容作为下一阶段的练习方向，尚不能据此判断个人对每个知识点的掌握情况。家长可结合实际作业记录了解练习过程，鼓励孩子说明每一步的依据。'
          + '后续请继续根据实际表现补充具体观察，以便形成更有针对性的建议，并按教师安排完成复习。',
        personalizedRemark: student.remark,
        learningSuggestion: `请${student.name}根据${student.keywords}安排个人复习。`
      }
    }))
    const p = payload({ students })
    const parsed = sharedResponse(feedbacks)
    const before = structuredClone(parsed)
    const expanded = expandCompactFeedbackResponse(parsed, p)
    const legacy = expandCompactFeedbackResponse({ feedbacks }, p)
    assert.deepEqual(expanded.feedbacks, legacy.feedbacks)
    assert.deepEqual(parsed, before)
    assert.equal(expanded.feedbacks.length, count)
    assert.equal(new Set(expanded.feedbacks.map((entry) => entry.templateFields.performanceText)).size, count)
    expanded.feedbacks.forEach((entry, index) => {
      assert.equal(entry.studentId, students[index].id)
      assert.equal(entry.name, students[index].name)
      assert.deepEqual(entry.templateFields, feedbacks[index].templateFields)
      assert.ok(entry.feedback.includes(feedbacks[index].templateFields.performanceText))
      assert.ok(entry.templateFields.performanceText.length >= 250 && entry.templateFields.performanceText.length <= 400)
      assert.ok(students.filter((_, other) => other !== index).every((other) => !entry.feedback.includes(other.name)))
      assert.equal(entry.templateFields.personalizedRemark, students[index].remark)
      assert.equal(Object.hasOwn(parsed.feedbacks[index].templateFields, 'courseContent'), false)
      assert.equal(Object.hasOwn(parsed.feedbacks[index].templateFields, 'courseKnowledgePoint'), false)
      assert.equal(Object.hasOwn(parsed.feedbacks[index].templateFields, 'subject'), false)
    })
    const compactCharacters = JSON.stringify(parsed).length
    const legacyCharacters = JSON.stringify({ feedbacks }).length
    const expandedCharacters = JSON.stringify({ feedbacks: expanded.feedbacks }).length
    assert.ok(compactCharacters < legacyCharacters, `${compactCharacters} compact characters < ${legacyCharacters} legacy characters`)
    assert.ok(compactCharacters < expandedCharacters * 0.6, `${compactCharacters} compact characters < 60% of ${expandedCharacters} expanded characters`)
  })
}

test('missing or malformed shared fields never fabricate successful feedbacks, even with legacy fallback data', () => {
  const valid = sharedResponse()
  const missingShared = { feedbacks: valid.feedbacks }
  assert.equal(expandCompactFeedbackResponse(missingShared, payload()).feedbacks[0].feedback, '')
  const invalid = [undefined, null, false, '', [], {}, { ...valid.sharedTemplateFields, performanceText: '不应共享任何学生表现。' }]
  for (const key of Object.keys(valid.sharedTemplateFields)) {
    const missing = { ...valid.sharedTemplateFields }
    delete missing[key]
    invalid.push(missing)
    for (const value of [null, 1, false, [], {}]) invalid.push({ ...valid.sharedTemplateFields, [key]: value })
  }
  for (const key of ['courseContent', 'courseKnowledgePoint']) invalid.push({ ...valid.sharedTemplateFields, [key]: '  ' })
  for (const sharedTemplateFields of invalid) {
    for (const feedbacks of [valid.feedbacks, [item({ feedback: '不能把这段当成成功结果。' })]]) {
      const parsed = { sharedTemplateFields, feedbacks }
      const expanded = expandCompactFeedbackResponse(parsed, payload())
      assert.equal(expanded.feedbacks[0].feedback, '')
      assert.equal(expandCompactFeedbackResponse(expanded, payload()).feedbacks[0].feedback, '')
    }
  }
})

test('shared-format entries still require their own personal fields and exact matching student identity', () => {
  const valid = sharedResponse()
  const invalid = [null, [], {}, { ...valid.feedbacks[0], studentId: '' }, { ...valid.feedbacks[0], studentId: 'foreign' },
    { ...valid.feedbacks[0], name: '' }, { ...valid.feedbacks[0], name: '其他学生' }]
  for (const key of ['studentId', 'name', 'templateFields']) {
    const missing = structuredClone(valid.feedbacks[0])
    delete missing[key]
    invalid.push(missing)
  }
  for (const key of Object.keys(valid.feedbacks[0].templateFields)) {
    const missing = structuredClone(valid.feedbacks[0])
    delete missing.templateFields[key]
    invalid.push(missing)
    for (const value of [null, 1, false, [], {}]) {
      const wrongType = structuredClone(valid.feedbacks[0])
      wrongType.templateFields[key] = value
      invalid.push(wrongType)
    }
  }
  invalid.push({ ...valid.feedbacks[0], templateFields: [] })
  invalid.push({ ...valid.feedbacks[0], templateFields: { ...valid.feedbacks[0].templateFields, performanceText: ' ' } })
  for (const entry of invalid) {
    const expanded = expandCompactFeedbackResponse({ ...valid, feedbacks: [valid.feedbacks[0], entry] }, payload())
    assert.ok(expanded.feedbacks[0].feedback)
    assert.equal(expanded.feedbacks[1].feedback, '')
  }
  const ambiguous = payload({ students: [...payload().students, { id: 's1', name: '另一位学生' }] })
  assert.equal(expandCompactFeedbackResponse(valid, ambiguous).feedbacks[0].feedback, '')
})

test('shared-format responses leave custom templates, class scope and extra generation instructions untouched', () => {
  const parsed = sharedResponse()
  for (const overrides of [{ template: '课程：{{课堂内容}}；{{课堂表现}}' }, { feedbackScope: 'class' }, { generationInstruction: '请缩短' }]) {
    assert.equal(expandCompactFeedbackResponse(parsed, payload(overrides)), parsed)
  }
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
    for (const parsed of [{ feedbacks: [item()] }, sharedResponse()]) {
      const expanded = expandCompactFeedbackResponse(parsed, p)
      const result = expanded.feedbacks[0]
      assert.ok(result.feedback.includes(`出门测成绩为${score}/120。`))
      assert.ok(result.templateFields.performanceText.includes(`出门测成绩为${score}/120。`))
      assert.deepEqual(expandCompactFeedbackResponse(expanded, p), expanded)
    }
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
    ...require('../lib/feedback-instructions'),
    ...require('../lib/ai-provider-error'),
    ...extraDependencies
  }
  const declarations = [...source.matchAll(/^((?:async )?function (\w+)\([^\n]*\) \{[\s\S]*?^\})/gm)]
    .filter((match) => !Object.hasOwn(dependencies, match[2]))
    .map((match) => match[1]).join('\n')
  return new Function(...Object.keys(dependencies), `${declarations}; return { ${names.join(',')} }`)(...Object.values(dependencies))
}

test('record labels and reordered complete phrases do not append an already integrated classroom fact', () => {
  const api = productionFunctions(['mergeStudentRemarkIntoPerformance'])
  const body = '在平行直线间距离的学习中，能说出应先统一两条直线方程中的 A、B 系数，这一表述抓住了使用公式前的重要条件，值得肯定。'
  for (const label of ['课堂记录：', '老师观察记录：', '测试用课堂记录：']) {
    assert.equal(api.mergeStudentRemarkIntoPerformance(body, `${label}能说出平行直线应先统一A、B系数`), body)
  }
})

test('teacher observations and evening study plans are integrated before advice instead of appended as a raw tail', () => {
  const api = productionFunctions(['mergeStudentRemarkIntoPerformance'])
  const body = '合成同学本次课堂总体表现优秀。建议接下来分类整理本节方法。完成练习后检查条件与结论。'
  const remark = '孩子基础比较好，晚修安排了专门提高难度的题目'
  const integrated = api.mergeStudentRemarkIntoPerformance(body, remark)
  assert.match(integrated, /总体表现优秀，学习基础比较好。/)
  assert.match(integrated, /晚修安排了专门提高难度的题目，建议接下来分类整理/)
  assert.ok(integrated.indexOf('提高难度') < integrated.indexOf('建议接下来'))
  assert.ok(integrated.endsWith('完成练习后检查条件与结论。'))
  assert.doesNotMatch(integrated, /课堂中，|备注[：:]/)
  assert.equal(api.mergeStudentRemarkIntoPerformance(integrated, remark), integrated)
})

test('previously appended literal remarks can be repositioned locally without losing or duplicating their facts', () => {
  const api = productionFunctions(['mergeStudentRemarkIntoPerformance'])
  const body = '合成同学本次课堂总体表现优秀。建议课后检查步骤。'
  const remark = '孩子基础比较好，晚修安排了专门提高难度的题目'
  const legacy = `${body}课堂中，${remark}。`
  const repaired = api.mergeStudentRemarkIntoPerformance(legacy, remark)
  assert.equal(repaired, api.mergeStudentRemarkIntoPerformance(body, remark))
  assert.equal(repaired.split('基础比较好').length, 2)
  assert.equal(repaired.split('晚修安排了').length, 2)
  const unrelated = `${body}课堂中，另有尚未补齐的课堂记录。`
  assert.match(api.mergeStudentRemarkIntoPerformance(unrelated, remark), /另有尚未补齐的课堂记录/)
})

test('integration retains missing negatives, precise scores and planned rather than completed practice', () => {
  const api = productionFunctions(['mergeStudentRemarkIntoPerformance'])
  const body = '合成同学本次课堂表现良好。出门测成绩为87.5/100。建议继续复核步骤。'
  const result = api.mergeStudentRemarkIntoPerformance(body, '基础尚不稳定，晚修未安排提高难度的题目')
  assert.match(result, /基础尚不稳定/)
  assert.match(result, /晚修未安排提高难度的题目/)
  assert.match(result, /87\.5\/100/)
  assert.doesNotMatch(result, /已完成|课堂中，/)
  assert.equal(api.mergeStudentRemarkIntoPerformance(result, '基础尚不稳定，晚修未安排提高难度的题目'), result)
})

test('phrase coverage retains omitted negatives, numeric conditions and facts split across unrelated sentences', () => {
  const api = productionFunctions(['isFeedbackDetailCovered', 'mergeStudentRemarkIntoPerformance'])
  const body = '在平行直线间距离的学习中，能说出应先统一两条直线方程中的 A、B 系数，值得肯定。'
  assert.equal(api.isFeedbackDetailCovered(body, '课堂记录：未能说出平行直线应先统一A、B系数'), false)
  assert.equal(api.isFeedbackDetailCovered(body, '课堂记录：能说出平行直线应先统一A、B系数且答对8题'), false)
  assert.equal(api.isFeedbackDetailCovered('能说出应先统一系数。另有平行直线间距离与A、B系数。', '课堂记录：能说出平行直线应先统一A、B系数'), false)
  assert.match(api.mergeStudentRemarkIntoPerformance(body, '遗漏点到直线距离公式分子绝对值'), /遗漏点到直线距离公式分子绝对值/)
})

test('production field normalization leaves personalized remarks empty without supplied facts', () => {
  const api = productionFunctions(['normalizeTemplateFields'])
  const student = { id: 's1', name: '小明', performance: '表现良好' }
  for (const fields of [{}, { personalizedRemark: '' }, { personalizedRemark: '   ' }]) {
    assert.equal(api.normalizeTemplateFields(fields, student).personalizedRemark, '')
  }
})

test('production field normalization preserves supplied personal details as fallback', () => {
  const api = productionFunctions(['normalizeTemplateFields'])
  const student = {
    id: 's1', name: '小明', remark: '本次请假，勿写到课表现',
    personality: '较内向', habit: '计算后会检查单位'
  }
  assert.equal(api.normalizeTemplateFields({}, student).personalizedRemark,
    '本次请假，勿写到课表现；平时性格：较内向；做题习惯：计算后会检查单位')
  for (const key of ['remark', 'personality', 'habit']) {
    const supplied = { id: 's1', name: '小明', [key]: student[key] }
    const prefix = key === 'personality' ? '平时性格：' : key === 'habit' ? '做题习惯：' : ''
    assert.equal(api.normalizeTemplateFields({}, supplied).personalizedRemark, prefix + student[key])
  }
})

test('production field normalization retains valid AI remarks rather than replacing them', () => {
  const api = productionFunctions(['normalizeTemplateFields'])
  const personalizedRemark = '按老师记录，本次请假，建议课后补看课堂讲义。'
  for (const student of [{ id: 's1', name: '小明' }, { id: 's1', name: '小明', remark: '本次请假' }]) {
    assert.equal(api.normalizeTemplateFields({ personalizedRemark }, student).personalizedRemark, personalizedRemark)
  }
})

test('production Chat and Responses prompts replace duplicate-body instructions for the default only', () => {
  const api = productionFunctions(['buildPlainPrompt', 'buildUserContent'])
  const p = payload({ lessonTitle: '分数性质', courseNote: '保留教师补充事实', homework: '第 4 题' })
  for (const prompt of [api.buildPlainPrompt(p, null), api.buildUserContent(p, null)[0].text]) {
    assert.match(prompt, /不要重复生成 feedback 正文/)
    assert.doesNotMatch(prompt, /"feedback":|每项包含 studentId、name、feedback|feedback 必须先套用老师模板/)
    assert.match(prompt, /sharedTemplateFields/)
    assert.doesNotMatch(prompt, /templateFields 必须包含 courseContent|每位学生的六个字段|templateFields\.subject/)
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
      return new Response(JSON.stringify({ status: 'completed', output_text: JSON.stringify(sharedResponse()) }), {
        headers: { 'content-type': 'application/json' }
      })
    }
  })
  const p = payload()
  const config = { model: 'unchanged-model', apiKey: 'synthetic', baseUrl: 'https://synthetic.invalid/v1' }
  const response = await api.requestOpenAI(p, null, config, { maxOutputTokens: 16000 })
  assert.deepEqual(calls[0].text.format.schema.required, ['sharedTemplateFields', 'feedbacks'])
  assert.deepEqual(calls[0].text.format.schema.properties.feedbacks.items.required, ['studentId', 'name', 'templateFields'])
  assert.deepEqual(calls[0].text.format.schema.properties.feedbacks.items.properties.templateFields.required,
    ['performanceText', 'personalizedRemark', 'learningSuggestion'])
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
  const invalidShared = sharedResponse()
  delete invalidShared.sharedTemplateFields.courseContent
  assert.throws(() => api.parseFeedbackResponse({ output_text: JSON.stringify(invalidShared) }, 'openai', p),
    (error) => error.code === 'AI_FEEDBACK_INCOMPLETE')
})

test('production batch passes compact payload into parsing and only retries the incomplete student', async () => {
  const calls = []
  const p = payload({ students: [{ id: 's1', name: '小明' }, { id: 's2', name: '小红' }] })
  const api = productionFunctions(['requestFeedbackBatch'], {
    requestAI: async (batch) => {
      calls.push(batch.students.map((student) => student.id))
      const feedbacks = batch.students.map((student) => item({ studentId: student.id, name: student.name,
        templateFields: { ...item().templateFields, performanceText: `${student.name}能运用分数的基本性质完成约分，建议继续练习通分。` } }))
      const parsed = sharedResponse(feedbacks)
      if (calls.length === 1) delete parsed.feedbacks[1].templateFields.performanceText
      return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(parsed) } }] }
    }
  })
  const results = await api.requestFeedbackBatch(p, null, { provider: 'custom' })
  assert.deepEqual(calls, [['s1', 's2'], ['s2']])
  assert.equal(results.length, 2)
  assert.ok(results.every((result) => result.feedback.includes('【课堂表现】')))
})

test('compact expansion preserves a conflicting duplicate ID for strict recovery instead of hiding the bad entry', async () => {
  const calls = []
  const p = payload({ students: [{ id: 's1', name: '小明' }, { id: 's2', name: '小红' }] })
  const api = productionFunctions(['requestFeedbackBatch'], {
    requestAI: async (batch) => {
      calls.push(batch.students.map((student) => student.id))
      const feedbacks = batch.students.map((student) => item({ studentId: student.id, name: student.name,
        templateFields: { ...item().templateFields, performanceText: `${student.name}学习分数的基本性质，继续练习通分。` } }))
      if (calls.length === 1) feedbacks.unshift(item({ studentId: 's1', name: '小红' }))
      return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(sharedResponse(feedbacks)) } }] }
    }
  })
  const results = await api.requestFeedbackBatch(p, null, { provider: 'custom' })
  assert.deepEqual(calls, [['s1', 's2'], ['s1']])
  assert.equal(results.length, 2)
  assert.equal(results[0].name, '小明')
  assert.equal(results[1].name, '小红')
})
