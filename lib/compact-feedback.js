'use strict'

const { buildStudentEvidenceInstructions } = require('./feedback-instructions')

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
const SHARED_FIELDS = ['courseContent', 'courseKnowledgePoint', 'subject']
const STUDENT_FIELDS = ['performanceText', 'personalizedRemark', 'learningSuggestion']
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
    '只返回 JSON：{"sharedTemplateFields":{"courseContent":"...","courseKnowledgePoint":"...","subject":"..."},"feedbacks":[{"studentId":"原始 id","name":"原始姓名","templateFields":{"performanceText":"...","personalizedRemark":"...","learningSuggestion":"..."}}]}。不要增加其他字段。',
    'sharedTemplateFields 的三个课程字符串字段每批只返回一次；每位学生的 templateFields 只返回 performanceText、personalizedRemark、learningSuggestion 三个个人字符串字段，不能把任何个人表现、备注或建议放入共享字段。studentId 和 name 必须与当前学生数据完全一致。',
    '共享 courseContent 用一句话总结本次所选章节的实际材料；共享 courseKnowledgePoint 用 1、2、3 分行列出有材料或教师补充依据的学习重点。资料不足时不为补齐三点猜写知识；不引入相邻章节、目录预告或旧反馈内容。共享 subject 根据本次材料判断，无法判断填空字符串。',
    '每位学生必须独立生成约 300 字的完整 performanceText 课堂表现段落，只融入该学生自己的 performance、keywords、remark、personality、habit 以及有依据的建议；不得复制其他学生的段落或把一人的表现套给多人。不要再加标题或重复课程内容。材料有限时保持克制，不用虚构课堂行为凑字数。',
    buildStudentEvidenceInstructions(),
    'personalizedRemark 仅保留该生真实结构化备注，没有备注填空字符串；learningSuggestion 保留该生后续建议，建议的核心也应自然融入该生 performanceText。',
    '出门测的分数、等级、请假状态会由程序从教师记录准确补入正文和图片报告；字段中无需重复写数字或等级。只有个人作答证据才支持具体掌握/失误判断，总分或试卷上存在某题都不能证明该生做对/做错该题。请假不等于零分，也不代表整节课未参加。',
    '以上仅改变 JSON 的传输形式；仍须遵守事实依据、学生对应、个性化表达和完整模板内容要求，不得删减学生或省略字段。'
  ].join('\n')
}

function getCompactFeedbackSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      sharedTemplateFields: {
        type: 'object',
        additionalProperties: false,
        properties: Object.fromEntries(SHARED_FIELDS.map((name) => [name, { type: 'string' }])),
        required: [...SHARED_FIELDS]
      },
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
              properties: Object.fromEntries(STUDENT_FIELDS.map((name) => [name, { type: 'string' }])),
              required: [...STUDENT_FIELDS]
            }
          },
          required: ['studentId', 'name', 'templateFields']
        }
      }
    },
    required: ['sharedTemplateFields', 'feedbacks']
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
  const hasSharedFields = Object.hasOwn(parsed, 'sharedTemplateFields')
  const sharedFields = parsed.sharedTemplateFields
  // A present but malformed shared block must not fall back to unrelated
  // per-student course fields. Only a response without this block is legacy.
  const validSharedFields = !hasSharedFields || (sharedFields && typeof sharedFields === 'object'
    && !Array.isArray(sharedFields)
    && Object.keys(sharedFields).length === SHARED_FIELDS.length
    && SHARED_FIELDS.every((name) => typeof sharedFields[name] === 'string')
    && ['courseContent', 'courseKnowledgePoint'].every((name) => text(sharedFields[name])))
  const students = Array.isArray(payload.students) ? payload.students : []
  const byId = new Map()
  for (const student of students) {
    const id = text(student && student.id)
    if (id) byId.set(id, byId.has(id) ? null : student)
  }

  const expanded = {
    ...parsed,
    feedbacks: parsed.feedbacks.map((item) => {
      const studentFields = item && item.templateFields
      // Keep course facts shared, but read every personal field from this
      // exact entry. Re-expanding an assembled six-field result is harmless.
      const fields = hasSharedFields && validSharedFields && studentFields
        ? { ...studentFields, ...sharedFields } : studentFields
      const student = item && byId.get(text(item.studentId))
      const valid = validSharedFields && student && text(item.name) === text(student.name)
        && studentFields && typeof studentFields === 'object' && !Array.isArray(studentFields)
        && fields && !Array.isArray(fields)
        && FIELD_NAMES.every((name) => typeof fields[name] === 'string')
        && BODY_FIELDS.every((name) => text(fields[name]))
      // Leave a missing result for the existing per-student recovery path.
      // Never turn malformed fields into a generic successful feedback.
      if (!valid) return { ...(item && typeof item === 'object' ? item : {}), feedback: '' }
      const templateFields = Object.fromEntries(FIELD_NAMES.map((name) => [name, fields[name]]))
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
  // Completed results expose the original response shape. Keep an invalid
  // shared block on partial results so a repeated expansion cannot reinterpret
  // malformed shared data as a successful legacy response.
  if (hasSharedFields && expanded.feedbacks.every((item) => text(item.feedback))) {
    delete expanded.sharedTemplateFields
  }
  return expanded
}

module.exports = {
  isCompactFeedbackEligible,
  buildCompactFeedbackInstructions,
  getCompactFeedbackSchema,
  expandCompactFeedbackResponse
}
