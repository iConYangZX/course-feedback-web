'use strict'

// This exact, versioned template is the only one whose prose we can assemble
// without interpreting or changing a teacher's own formatting instructions.
const DEFAULT_TEMPLATE = [
  '家长您好，本次课程反馈如下：',
  '【课堂内容】',
  '（根据课件一句话总结）',
  '【学习重点】',
  '（根据课件内容简短，列1、2、3点）',
  '【课堂表现】',
  '（根据课件内容以及学生表现和备注写，300字左右）'
].join('\n')

const FIELD_NAMES = [
  'courseContent', 'courseKnowledgePoint', 'performanceText',
  'personalizedRemark', 'learningSuggestion', 'subject'
]
const BODY_FIELDS = ['courseContent', 'courseKnowledgePoint', 'performanceText']

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function isCompactFeedbackEligible(payload = {}) {
  return Boolean(payload && payload.template === DEFAULT_TEMPLATE
    && payload.feedbackScope === 'individual'
    && !String(payload.generationInstruction || '').trim())
}

function buildCompactFeedbackInstructions() {
  return [
    '本次使用已确认的系统默认模板。程序会把结构化字段准确组装为完整反馈，因此不要重复生成 feedback 正文。',
    '只返回 JSON：{"feedbacks":[{"studentId":"原始 id","name":"原始姓名","templateFields":{"courseContent":"...","courseKnowledgePoint":"...","performanceText":"...","personalizedRemark":"...","learningSuggestion":"...","subject":"..."}}]}。',
    '每位学生必须返回上述六个字符串字段，studentId 和 name 必须与当前学生数据完全一致。',
    'courseContent 用一句话总结课件；courseKnowledgePoint 用 1、2、3 分行列出学习重点，必须包含具体知识点。',
    'performanceText 是约 300 字的完整课堂表现段落，融入该学生的表现、关键词、备注以及有依据的建议；不要再加标题或重复课程内容。',
    'personalizedRemark 仅保留结构化备注；learningSuggestion 保留该生后续建议，建议的核心也应自然融入 performanceText。subject 根据材料判断，无法判断填空字符串。',
    '出门测的分数、等级、请假状态会由程序从教师记录准确补入正文和图片报告；字段中无需重复写数字或等级，仍须结合测试知识点分析学习情况。',
    '以上仅改变 JSON 的传输形式；仍须遵守事实依据、学生对应、个性化表达和完整模板内容要求，不得删减学生或省略字段。'
  ].join('\n')
}

function getCompactFeedbackSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      feedbacks: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            studentId: { type: 'string' },
            name: { type: 'string' },
            templateFields: {
              type: 'object',
              additionalProperties: false,
              properties: Object.fromEntries(FIELD_NAMES.map((name) => [name, { type: 'string' }])),
              required: [...FIELD_NAMES]
            }
          },
          required: ['studentId', 'name', 'templateFields']
        }
      }
    },
    required: ['feedbacks']
  }
}

function findScoreRow(student, payload) {
  const rows = payload.exitTest && Array.isArray(payload.exitTest.students)
    ? payload.exitTest.students.filter((row) => row && typeof row === 'object')
    : []
  const byId = rows.filter((row) => text(row.id) === text(student.id) && text(row.id))
  if (byId.length) return byId.length === 1 ? byId[0] : null
  // Name-only records are accepted only when unambiguous. An explicit foreign
  // ID must never borrow a same-name student's grade.
  const sameNameStudents = (Array.isArray(payload.students) ? payload.students : [])
    .filter((entry) => text(entry && entry.name) === text(student.name))
  if (sameNameStudents.length !== 1) return null
  const byName = rows.filter((row) => !text(row.id) && text(row.name) === text(student.name))
  return byName.length === 1 ? byName[0] : null
}

function getScoreSentence(student, payload) {
  const row = findScoreRow(student, payload)
  if ((row && row.absent) || text(student.exitTestScore) === '请假') {
    return '本次出门测请假，成绩不计入班级统计。'
  }
  if (row) {
    if (payload.exitTest.mode === 'grade' && text(row.grade)) return `出门测等级为${text(row.grade)}。`
    if (payload.exitTest.mode !== 'grade'
      && (typeof row.score === 'number' || (typeof row.score === 'string' && row.score.trim()))) {
      const score = typeof row.score === 'number' ? row.score : Number(row.score)
      if (Number.isFinite(score)) {
        const total = payload.exitTest.totalScore === null || payload.exitTest.totalScore === undefined
          || payload.exitTest.totalScore === '' ? 100 : payload.exitTest.totalScore
        return `出门测成绩为${score}/${total}。`
      }
    }
  }
  const score = text(student.exitTestScore)
  return score ? `出门测成绩为${score}。` : ''
}

function appendScore(performanceText, scoreSentence) {
  if (!scoreSentence || performanceText.includes(scoreSentence)) return performanceText
  const punctuation = /[。！？!?]$/.test(performanceText) ? '' : '。'
  return `${performanceText}${punctuation}${scoreSentence}`
}

function expandCompactFeedbackResponse(parsed, payload = {}) {
  if (!isCompactFeedbackEligible(payload) || !parsed || !Array.isArray(parsed.feedbacks)) return parsed
  const students = Array.isArray(payload.students) ? payload.students : []
  const byId = new Map()
  for (const student of students) {
    const id = text(student && student.id)
    if (id) byId.set(id, byId.has(id) ? null : student)
  }

  return {
    ...parsed,
    feedbacks: parsed.feedbacks.map((item) => {
      const fields = item && item.templateFields
      const student = item && byId.get(text(item.studentId))
      const valid = student && text(item.name) === text(student.name)
        && fields && !Array.isArray(fields)
        && FIELD_NAMES.every((name) => typeof fields[name] === 'string')
        && BODY_FIELDS.every((name) => text(fields[name]))
      // Leave a missing result for the existing per-student recovery path.
      // Never turn malformed fields into a generic successful feedback.
      if (!valid) return { ...(item && typeof item === 'object' ? item : {}), feedback: '' }
      const templateFields = { ...fields }
      templateFields.performanceText = appendScore(text(fields.performanceText), getScoreSentence(student, payload))
      const feedback = [
        '家长您好，本次课程反馈如下：',
        '【课堂内容】', text(fields.courseContent),
        '【学习重点】', text(fields.courseKnowledgePoint),
        '【课堂表现】', templateFields.performanceText
      ].join('\n')
      return { ...item, studentId: student.id, name: student.name, templateFields, feedback }
    })
  }
}

module.exports = {
  isCompactFeedbackEligible,
  buildCompactFeedbackInstructions,
  getCompactFeedbackSchema,
  expandCompactFeedbackResponse
}
