const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { normalizeAIProviderError } = require('../lib/ai-provider-error')
const { expandCompactFeedbackResponse } = require('../lib/compact-feedback')

// Load real orchestration/parser functions while replacing the provider boundary.
// No server startup, credentials, network, or invented fallback feedback is used.
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')
const declarations = new Map([...source.matchAll(/^((?:async )?function (\w+)\([^\n]*\) \{[\s\S]*?^\})/gm)]
  .map((match) => [match[2], match[1]]))
const constantDeclarations = [...source.matchAll(/^const ([A-Z][A-Z0-9_]*FEEDBACK[A-Z0-9_]*|FEEDBACK_[A-Z0-9_]+) = ([0-9]+)\s*$/gm)]
  .map((match) => `const ${match[1]} = ${match[2]}`)

function load(requestAI) {
  const requested = ['requestFeedbacks', 'requestFeedbackBatch', 'matchFeedbacksByStudent', 'assertCompleteFeedbacks',
    'hasConflictingFeedbackStudentName', 'sanitizeFeedbackStudentNames', 'normalizeFeedbacks']
  const included = new Set()
  function include(name) {
    if (name === 'requestAI' || included.has(name)) return
    assert.ok(declarations.has(name), `production function ${name} exists`)
    included.add(name)
    const body = declarations.get(name)
    for (const dependency of declarations.keys()) {
      if (new RegExp(`\\b${dependency}\\b`).test(body)) include(dependency)
    }
  }
  requested.forEach(include)
  const code = `${constantDeclarations.join('\n')}\n${[...included].map((name) => declarations.get(name)).join('\n')}`
  return new Function('requestAI', 'console', 'normalizeAIProviderError', 'setTimeout', 'expandCompactFeedbackResponse', `${code}; return { ${requested.join(',')} }`)(requestAI, { error() {} }, normalizeAIProviderError, (callback) => setImmediate(callback), expandCompactFeedbackResponse)
}

const config = { provider: 'custom', model: 'gpt-5.6-sol' }
const material = { extractedText: '真实读取的合成数学课件摘要', visionImages: [] }
const students = (count) => Array.from({ length: count }, (_, index) => ({ id: `s${index + 1}`, name: `合成学生${index + 1}` }))
const payloadFor = (count) => ({ students: students(count), feedbackScope: 'individual', lessonTitle: '分数应用' })
const itemFor = (student, feedback = `provider-confirmed:${student.id}`) => ({ studentId: student.id, name: student.name, feedback })
const chat = (content, finish_reason = 'stop') => ({ choices: [{ message: { content }, finish_reason }] })
const completed = (items) => chat(JSON.stringify({ feedbacks: items }))

test('20 students use the production three-person default and all results come from the provider', async () => {
  const calls = []
  const api = load(async (payload, courseware, aiConfig) => {
    assert.equal(courseware, material)
    assert.equal(aiConfig, config)
    calls.push(payload.students.map((student) => student.id))
    return completed(payload.students.map((student) => itemFor(student)))
  })
  const result = await api.requestFeedbacks(payloadFor(20), material, config)
  assert.equal(calls.length, 7)
  assert.deepEqual(calls.map((batch) => batch.length), [3, 3, 3, 3, 3, 3, 2])
  assert.equal(result.feedbacks.length, 20)
  assert.equal(new Set(result.feedbacks.map((item) => item.studentId)).size, 20)
  for (const student of students(20)) {
    const item = result.feedbacks.find((value) => value.studentId === student.id)
    assert.equal(item.feedback, `provider-confirmed:${student.id}`)
  }
})

test('batching and missing-student recovery never borrow a same-name student’s exit-test grade', async () => {
  const roster = [
    { id: 's1', name: '同名学生' }, { id: 's2', name: '唯一学生' },
    { id: 's3', name: '其他学生' }, { id: 's4', name: '同名学生' }
  ]
  const calls = []
  const api = load(async (payload) => {
    calls.push({ ids: payload.students.map((student) => student.id), scores: payload.exitTest.students })
    // Omit s1 once to exercise the real missing-student recovery path too.
    const returned = payload.students.length > 1 ? payload.students.slice(1) : payload.students
    return completed(returned.map((student) => itemFor(student)))
  })
  const result = await api.requestFeedbacks({
    students: roster, feedbackScope: 'individual', template: '保留用户自定义模板', lessonTitle: '直线综合',
    exitTest: { mode: 'score', totalScore: 100, students: [
      { id: 's4', name: '同名学生', score: 99 },
      { name: '同名学生', score: 88 },
      { name: '唯一学生', score: 75 }
    ] }
  }, material, config)
  assert.equal(result.feedbacks.length, 4)
  assert.equal(result.partial, false)
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.find((call) => call.ids.length === 3).scores, [{ name: '唯一学生', score: 75 }])
  assert.deepEqual(calls.find((call) => call.ids.length === 1 && call.ids[0] === 's4').scores,
    [{ id: 's4', name: '同名学生', score: 99 }])
  assert.deepEqual(calls.find((call) => call.ids.length === 1 && call.ids[0] === 's1').scores, [])
})

for (const failure of ['truncated', 'invalid JSON']) {
  test(`a five-person batch recovers ${failure} by requesting smaller batches`, async () => {
    const calls = []
    const api = load(async (payload) => {
      calls.push(payload.students.map((student) => student.id))
      if (payload.students.length > 2) {
        if (failure === 'truncated') return chat('{"feedbacks":[', 'length')
        if (failure === 'invalid JSON') return chat('malformed provider output')
      }
      return completed(payload.students.map((student) => itemFor(student)))
    })
    const feedbacks = await api.requestFeedbackBatch(payloadFor(5), material, config)
    assert.equal(calls[0].length, 5)
    assert.ok(calls.slice(1).every((batch) => batch.length < 5))
    assert.equal(feedbacks.length, 5)
    assert.equal(new Set(feedbacks.map((item) => item.studentId)).size, 5)
    assert.ok(feedbacks.every((item) => item.feedback === `provider-confirmed:${item.studentId}`))
  })
}

test('a valid partial response preserves completed students and requests only the missing student', async () => {
  const calls = []
  const api = load(async (payload) => {
    calls.push(payload.students.map((student) => student.id))
    if (calls.length === 1) {
      return completed([itemFor(payload.students[2], 'first-response:s3'), itemFor(payload.students[0], 'first-response:s1')])
    }
    assert.deepEqual(payload.students.map((student) => student.id), ['s2'])
    return completed([itemFor(payload.students[0], 'recovered:s2')])
  })
  const result = await api.requestFeedbacks(payloadFor(3), material, config)
  assert.deepEqual(calls, [['s1', 's2', 's3'], ['s2']])
  assert.deepEqual(new Map(result.feedbacks.map((item) => [item.studentId, item.feedback])),
    new Map([['s1', 'first-response:s1'], ['s2', 'recovered:s2'], ['s3', 'first-response:s3']]))
})

test('one-person truncation increases output budget and succeeds without dropping the material', async () => {
  const budgets = []
  const api = load(async (payload, courseware, aiConfig, options = {}) => {
    assert.equal(courseware, material)
    assert.equal(payload.students.length, 1)
    budgets.push(options.maxOutputTokens)
    return budgets.length === 1 ? chat('{"feedbacks":', 'length') : completed([itemFor(payload.students[0])])
  })
  const result = await api.requestFeedbacks(payloadFor(1), material, config)
  assert.equal(result.feedbacks.length, 1)
  assert.equal(budgets.length, 2)
  assert.ok(budgets[0] >= 8000)
  assert.ok(budgets[1] > budgets[0])
  assert.ok(budgets[1] <= 16000)
})

test('an unrecoverable single student stops after at most three attempts and returns no fabricated result', async () => {
  let calls = 0
  const api = load(async () => {
    calls += 1
    return chat('{"feedbacks":', 'length')
  })
  await assert.rejects(api.requestFeedbacks(payloadFor(1), material, config))
  assert.ok(calls >= 2 && calls <= 3, `bounded attempts: ${calls}`)
})

test('exhausted nested missing-student recovery never regenerates completed ancestors', async () => {
  const calls = []
  const api = load(async (payload) => {
    calls.push(payload.students.map((student) => student.id))
    if (payload.students.length > 1) return completed([itemFor(payload.students[0])])
    return chat('{"feedbacks":', 'length')
  })
  const result = await api.requestFeedbacks(payloadFor(3), material, config)
  assert.equal(result.partial, true)
  assert.deepEqual(result.feedbacks.map((item) => item.studentId), ['s1', 's2'])
  assert.deepEqual(result.failedStudents.map((item) => item.studentId), ['s3'])
  assert.deepEqual(calls.slice(0, 2), [['s1', 's2', 's3'], ['s2', 's3']])
  assert.ok(calls.length >= 4 && calls.length <= 5, `no ancestor retries: ${calls.length}`)
  assert.ok(calls.slice(2).every((batch) => batch.length === 1 && batch[0] === 's3'))
})

test('authentication failures propagate once instead of splitting or retrying the batch', async () => {
  let calls = 0
  const denied = Object.assign(new Error('AI 服务认证失败，请联系管理员检查 API 配置'), { status: 401 })
  const api = load(async () => { calls += 1; throw denied })
  await assert.rejects(api.requestFeedbackBatch(payloadFor(3), material, config), (error) => error === denied)
  assert.equal(calls, 1)
})

test('recursive recovery keeps the global provider concurrency at three and completes all 20 students', async () => {
  let active = 0
  let peak = 0
  const api = load(async (payload) => {
    active += 1
    peak = Math.max(peak, active)
    try {
      await new Promise((resolve) => setImmediate(resolve))
      return payload.students.length > 1 ? chat('invalid JSON') : completed([itemFor(payload.students[0])])
    } finally {
      active -= 1
    }
  })
  const result = await api.requestFeedbacks(payloadFor(20), material, config)
  assert.equal(result.feedbacks.length, 20)
  assert.ok(peak <= 3, `provider concurrency must stay bounded: ${peak}`)
  assert.equal(active, 0)
})

test('whole-class feedback keeps its group intact while recovering output truncation', async () => {
  const calls = []
  const payload = { ...payloadFor(5), feedbackScope: 'class' }
  const api = load(async (requested) => {
    calls.push(requested.students.map((student) => student.id))
    return calls.length === 1 ? chat('{"feedbacks":', 'length') : completed(requested.students.map((student) => itemFor(student)))
  })
  const result = await api.requestFeedbacks(payload, material, config)
  assert.equal(result.feedbacks.length, 5)
  assert.deepEqual(calls, [payload.students.map((student) => student.id), payload.students.map((student) => student.id)])
})

test('name matching rejects unknown explicit IDs and ambiguous names without consuming one result twice', () => {
  const api = load(async () => { throw new Error('provider must not be called') })
  const roster = [{ id: 'a', name: '同名学生' }, { id: 'b', name: '同名学生' }, { id: 'c', name: '独立姓名' }]
  const onlyUnknown = api.matchFeedbacksByStudent(roster, [{ studentId: 'wrong-id', name: '独立姓名', feedback: '不得误配' }])
  assert.equal(onlyUnknown.size, 0)
  const ambiguous = api.matchFeedbacksByStudent(roster, [{ name: '同名学生', feedback: '不能判断属于谁' }])
  assert.equal(ambiguous.size, 0)
  const matches = api.matchFeedbacksByStudent(roster, [
    { studentId: 'b', name: '同名学生', feedback: '仅属于b' },
    { name: '独立姓名', feedback: '唯一姓名可匹配' }
  ])
  assert.equal(matches.size, 2)
  assert.equal(matches.has('a'), false)
  assert.equal(matches.get('b').feedback, '仅属于b')
  assert.equal(matches.get('c').feedback, '唯一姓名可匹配')
  assert.equal(new Set(matches.values()).size, matches.size)
})

for (const [label, invalidItems] of [
  ['a correct ID with a conflicting nonempty name', [
    { studentId: 's1', name: '合成学生2', feedback: 'wrong-student' },
    { name: '合成学生1', feedback: 'must-not-bypass-conflict' }
  ]],
  ['a duplicate provider ID', [
    { studentId: 's1', name: '合成学生1', feedback: 'first-duplicate' },
    { studentId: 's1', name: '合成学生1', feedback: 'second-duplicate' },
    { name: '合成学生1', feedback: 'must-not-bypass-conflict' }
  ]],
  ['duplicate name-only provider entries', [
    { name: '合成学生1', feedback: 'first-duplicate' },
    { name: '合成学生1', feedback: 'second-duplicate' }
  ]]
]) {
  test(`two-student partial recovery rejects ${label} and only regenerates the invalid student`, async () => {
    const calls = []
    const api = load(async (payload) => {
      calls.push(payload.students.map((student) => student.id))
      if (calls.length === 1) return completed([...invalidItems, itemFor(payload.students[1], 'keep-s2')])
      assert.deepEqual(payload.students.map((student) => student.id), ['s1'])
      // Correct unique IDs remain compatible with providers that omit name.
      return completed([{ studentId: 's1', feedback: 'recovered-s1' }])
    })
    const result = await api.requestFeedbacks(payloadFor(2), material, config)
    assert.deepEqual(calls, [['s1', 's2'], ['s1']])
    assert.equal(result.partial, false)
    assert.deepEqual(result.feedbacks.map(({ studentId, name, feedback }) => ({ studentId, name, feedback })), [
      { studentId: 's1', name: '合成学生1', feedback: 'recovered-s1' },
      { studentId: 's2', name: '合成学生2', feedback: 'keep-s2' }
    ])
  })
}

for (const count of [2, 14, 20]) {
  test(`${count} students preserve same-name ambiguity across batches and only recover missing identities`, async () => {
    const payload = payloadFor(count)
    payload.students[0].name = '同名学生'
    payload.students[count - 1].name = '同名学生'
    const repeatedIds = new Set(['s1', `s${count}`])
    const attempts = new Map()
    const calls = []
    const progress = []
    const api = load(async (requested) => {
      calls.push(requested.students.map((student) => student.id))
      return completed(requested.students.map((student) => {
        const attempt = (attempts.get(student.id) || 0) + 1
        attempts.set(student.id, attempt)
        if (repeatedIds.has(student.id)) {
          assert.equal(student.requiresFeedbackId, true, 'original roster ambiguity survives singleton recovery')
          if (attempt === 1) return { name: student.name, feedback: 'ambiguous-name-must-not-be-used' }
        }
        return itemFor(student, `confirmed-${student.id}`)
      }))
    })
    const result = await api.requestFeedbacks(payload, material, config, (event) => progress.push(event))
    assert.equal(result.partial, false)
    assert.equal(result.feedbacks.length, count)
    for (const student of payload.students) {
      assert.equal(attempts.get(student.id), repeatedIds.has(student.id) ? 2 : 1,
        'completed students must never be regenerated')
      assert.equal(result.feedbacks.find((item) => item.studentId === student.id).feedback, `confirmed-${student.id}`)
      assert.equal(Object.hasOwn(student, 'requiresFeedbackId'), false, 'teacher roster is not mutated')
    }
    assert.ok(calls.filter((batch) => batch.length === 1).some((batch) => batch[0] === 's1'))
    assert.ok(calls.filter((batch) => batch.length === 1).some((batch) => batch[0] === `s${count}`))
    assert.ok(progress.flatMap((event) => event.feedbacks || [])
      .every((item) => !item.feedback.includes('ambiguous-name-must-not-be-used')))
  })
}

test('strict matching accepts omitted or blank names only with unique matching IDs', () => {
  const api = load(async () => { throw new Error('provider must not be called') })
  const roster = students(2)
  const matches = api.matchFeedbacksByStudent(roster, [
    { studentId: 's1', feedback: 'no-name' },
    { studentId: 's2', name: '  ', feedback: 'blank-name' }
  ])
  assert.equal(matches.get('s1').feedback, 'no-name')
  assert.equal(matches.get('s2').feedback, 'blank-name')
  assert.equal(api.matchFeedbacksByStudent([
    { id: 's1', name: '甲' }, { id: 's1', name: '乙' }
  ], [{ studentId: 's1', feedback: 'duplicate-roster-id' }]).size, 0)
})

for (const field of ['feedback', 'performanceText', 'personalizedRemark', 'learningSuggestion']) {
  test(`a foreign student name in ${field} is rejected before progress, and only that student is retried`, async () => {
    const calls = [], progress = []
    const payload = { ...payloadFor(2), students: [{ id: 's1', name: '张三' }, { id: 's2', name: '李四' }] }
    const api = load(async (requested) => {
      calls.push(requested.students.map((student) => student.id))
      if (calls.length === 1) {
        const wrong = { ...itemFor(requested.students[0], '张三的真实反馈'), templateFields: {} }
        if (field === 'feedback') wrong.feedback = '李四今天主动举手三次。'
        else wrong.templateFields[field] = '李四今天主动举手三次。'
        return completed([wrong, itemFor(requested.students[1], 'keep-s2')])
      }
      return completed([itemFor(requested.students[0], 'recovered-s1')])
    })
    const result = await api.requestFeedbacks(payload, material, config, (event) => progress.push(event))
    assert.deepEqual(calls, [['s1', 's2'], ['s1']])
    assert.deepEqual(result.feedbacks.map((item) => item.feedback), ['recovered-s1', 'keep-s2'])
    assert.ok(progress.flatMap((event) => event.feedbacks || []).every((item) => !JSON.stringify(item).includes('主动举手三次')))
  })
}

for (const count of [14, 20]) {
  test(`${count} students catch cross-batch foreign names while preserving shared and containing names`, async () => {
    const payload = payloadFor(count)
    payload.students[0].name = '张三丰'
    payload.students[1].name = '同名学生'
    payload.students[3].name = '张三'
    payload.students[count - 1].name = '同名学生'
    const rosterSnapshot = payload.students.map(({ id, name }) => ({ id, name }))
    const attempts = new Map(), progress = []
    const api = load(async (requested) => {
      assert.deepEqual(requested.feedbackIdentityRoster, rosterSnapshot, 'all batches and recovery keep the full identity snapshot')
      return completed(requested.students.map((student) => {
        const attempt = (attempts.get(student.id) || 0) + 1
        attempts.set(student.id, attempt)
        const result = itemFor(student, `${student.name}：confirmed-${student.id}`)
        if (attempt === 1 && student.id === 's3') {
          result.templateFields = { performanceText: '同名学生的反馈不能移给其他学生。' }
        }
        if (attempt === 1 && student.id === 's4') result.feedback = '张三丰的反馈不能移给张三。'
        return result
      }))
    })
    const result = await api.requestFeedbacks(payload, material, config, (event) => progress.push(event))
    assert.equal(result.partial, false)
    assert.equal(result.feedbacks.length, count)
    for (const student of payload.students) {
      assert.equal(attempts.get(student.id), ['s3', 's4'].includes(student.id) ? 2 : 1)
      assert.equal(result.feedbacks.find((item) => item.studentId === student.id).feedback, `${student.name}：confirmed-${student.id}`)
    }
    assert.ok(progress.flatMap((event) => event.feedbacks || []).every((item) => !JSON.stringify(item).includes('不能移给')))
    assert.equal(Object.hasOwn(payload, 'feedbackIdentityRoster'), false, 'original teacher payload is unchanged')
  })

  test(`${count}-student manual partial retry retains original duplicate-name and foreign-name context`, async () => {
    const fullRoster = students(count)
    fullRoster[0].name = fullRoster[count - 1].name = '同名学生'
    fullRoster[1].name = '张三丰'
    const payload = { ...payloadFor(1), students: [fullRoster[0]], feedbackIdentityRoster: fullRoster }
    const calls = []
    const api = load(async (requested) => {
      calls.push(requested.students.map((student) => student.id))
      assert.equal(requested.students[0].requiresFeedbackId, true)
      assert.equal(requested.feedbackIdentityRoster.length, count)
      if (calls.length === 1) return completed([{ name: '同名学生', feedback: 'ambiguous-name' }])
      if (calls.length === 2) return completed([itemFor(requested.students[0], '张三丰的备注不可串给当前学生。')])
      return completed([itemFor(requested.students[0], 'confirmed-only-missing-s1')])
    })
    const result = await api.requestFeedbacks(payload, material, config)
    assert.deepEqual(calls, [['s1'], ['s1'], ['s1']])
    assert.equal(result.feedbacks.length, 1)
    assert.equal(result.feedbacks[0].feedback, 'confirmed-only-missing-s1')
  })
}

test('whole-class feedback may mention classmates and remains one request', async () => {
  const payload = { ...payloadFor(2), feedbackScope: 'class' }
  let calls = 0
  const api = load(async (requested) => {
    calls += 1
    return completed(requested.students.map((student) => itemFor(student, '合成学生1与合成学生2参与了本节课程。')))
  })
  const result = await api.requestFeedbacks(payload, material, config)
  assert.equal(result.feedbacks.length, 2)
  assert.equal(calls, 1)
})

test('containing names are matched longest-first and single-character names do not trigger broad false alarms', () => {
  const api = load(async () => { throw new Error('provider must not be called') })
  const roster = [{ id: 'a', name: '张三丰' }, { id: 'b', name: '张三' }, { id: 'c', name: '方' }]
  assert.equal(api.hasConflictingFeedbackStudentName({ feedback: '张三丰认真学习方程。' }, roster[0], roster), false)
  assert.equal(api.hasConflictingFeedbackStudentName({ feedback: '张三认真学习方程。' }, roster[1], roster), false)
  assert.equal(api.hasConflictingFeedbackStudentName({ feedback: '张三丰认真学习。' }, roster[1], roster), true)
  assert.equal(api.hasConflictingFeedbackStudentName({ feedback: '张三认真学习。' }, roster[0], roster), true)
  assert.equal(api.hasConflictingFeedbackStudentName({ feedback: '张三丰与张三一起完成。' }, roster[0], roster), true)
  assert.equal(api.sanitizeFeedbackStudentNames('张三丰认真学习方程。', roster[0], roster), '张三丰认真学习方程。')
})

test('normalization never disguises another student’s prose by renaming it or diverges from image fields', () => {
  const api = load(async () => { throw new Error('provider must not be called') })
  const roster = [{ id: 's1', name: '张三' }, { id: 's2', name: '李四' }]
  const text = '李四今天主动举手三次。'
  const item = { studentId: 's1', name: '张三', feedback: text, templateFields: { performanceText: text } }
  assert.equal(api.hasConflictingFeedbackStudentName(item, roster[0], roster), true)
  // Such an item cannot pass requestFeedbackBatch. If old stored content is
  // normalized, keep the evidence visible instead of silently falsifying it.
  const normalized = api.normalizeFeedbacks([item], [roster[0]], { students: roster })[0]
  assert.equal(normalized.feedback, text)
  assert.equal(normalized.templateFields.performanceText, text)
})
