const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8')

function harness() {
  const context = vm.createContext({
    document: { addEventListener() {} }, window: {}, console, setTimeout, clearTimeout
  })
  vm.runInContext(source, context)
  const { state, els } = vm.runInContext('({ state, els })', context)
  state.mode = 'class'
  els.courseNoteInput = { value: '后来输入的第10讲双曲线内容，不属于本次课' }
  const student = { id: 's1', name: '合成学生' }
  const payload = {
    mode: 'class', feedbackFormat: 'image', feedbackScope: 'individual',
    className: '合成班级', lessonTitle: '第04讲 直线综合',
    courseNote: '教材讲次：第04讲 直线综合（第 85-102 页）',
    selectedPdfPages: Array.from({ length: 18 }, (_, index) => 85 + index),
    students: [student]
  }
  const render = (item) => context.renderImageReportSheet({
    item: { studentId: student.id, name: student.name, scope: 'individual', ...item },
    index: 0, reportDate: new Date('2026-10-04T00:00:00Z'), reportPayload: payload,
    lessonTitle: payload.lessonTitle, homeworkText: '', reportScores: [],
    selectedClass: { name: '当前另一个班级' }, selectedProfile: null
  })
  return { context, state, els, student, payload, render }
}

function enablePreview(h, payload, feedbacks) {
  h.els.feedbackFormatSelect = { value: 'image' }
  h.els.imageReportPanel = { classList: { toggle() {} } }
  h.els.imageReportPreview = { innerHTML: '' }
  h.els.lessonTitleInput = { value: '后来输入的第10讲双曲线主题' }
  h.els.homeworkInput = { value: '后来输入的第10讲双曲线作业' }
  h.context.getSelectedClass = () => ({ name: '后来切换的班级', students: [] })
  h.context.getSelectedOneProfile = () => ({ id: 'later-student', name: '后来切换的学生' })
  h.state.lastGeneratedPayload = payload
  h.state.feedbacks = feedbacks
}

test('image sections preserve the selected straight-line lesson from the generated body over divergent auxiliary fields', () => {
  const h = harness()
  const html = h.render({
    feedback: '【学科】数学\n【课堂内容】本节课学习直线方程与斜率的综合应用。\n【学习重点】1、两直线的位置关系。\n2、点到直线的距离。\n【课堂表现】合成学生能结合题目条件选择直线方程。',
    templateFields: {
      subject: '物理', courseContent: '第10讲双曲线旧字段',
      courseKnowledgePoint: '双曲线离心率旧字段', performanceText: '旧课堂表现'
    }
  })
  assert.match(html, /数学课程反馈报告/)
  assert.match(html, /第04讲 直线综合/)
  assert.match(html, /直线方程与斜率的综合应用/)
  assert.match(html, /点到直线的距离/)
  assert.doesNotMatch(html, /双曲线|物理|旧课堂表现/)
})

test('an unheaded custom feedback body uses only its own complete topic fields in the image', () => {
  const h = harness()
  const html = h.render({
    feedback: '合成学生今天能够认真判断直线与坐标轴的交点，课堂表现良好。',
    templateFields: {
      subject: '数学', courseContent: '学习直线综合问题中的方程选择与计算。',
      courseKnowledgePoint: '1、直线的斜率。\n2、两点式和一般式的转换。',
      performanceText: '结构化课堂表现', learningSuggestion: '课后巩固直线方程。'
    }
  })
  assert.match(html, /学习直线综合问题中的方程选择与计算/)
  assert.match(html, /两点式和一般式的转换/)
  assert.match(html, /认真判断直线与坐标轴的交点/)
  assert.doesNotMatch(html, /双曲线|本节课课件中的核心知识点/)
})

test('image feedback does not invent a subject when neither body nor fields names one', () => {
  const h = harness()
  const html = h.render({
    feedback: '【课程内容】根据课堂材料讨论问题。\n【核心重点】1、说明解题依据。\n【学生表现】合成学生能主动表达。',
    templateFields: { subject: '' }
  })
  assert.match(html, /<h2>课程反馈报告<\/h2>/)
  assert.doesNotMatch(html, /数学课程反馈报告|物理课程反馈报告/)
})

test('image feedback retains the complete generated knowledge and performance paragraphs', () => {
  const h = harness()
  const knowledge = Array.from({ length: 24 }, (_, index) => `${index + 1}、直线题型${index + 1}与条件核验。`).join('\n')
  const performance = '合成学生在本次课堂中逐步完善直线方程的书写。'.repeat(30) + '最后仍须复核斜率不存在的情况。'
  const html = h.render({
    feedback: `【课堂内容】直线综合。\n【学习重点】${knowledge}\n【课堂表现】${performance}`,
    templateFields: {}
  })
  assert.match(html, /24、直线题型24与条件核验/)
  assert.ok(html.includes(performance))
  assert.doesNotMatch(html, /双曲线/)
})

test('inline bracketed concepts and twelve multiline points do not split the actual image report sections', () => {
  const h = harness()
  const courseContent = '研究【定义域】与【值域】，理解“【课堂表现】”只是这一句中的示例标签。'
  const focus = Array.from({ length: 12 }, (_, index) => `${index + 1}、【定义域】先列出限制条件，再完成第 ${index + 1} 项条件核验。`).join('\n')
  const performance = '【待巩固】合成学生能说明每一步的依据。\n继续检查【取值范围】并保留最后一段课堂表现。'
  const feedback = `【学科】数学\n【课堂内容】${courseContent}\n【学习重点】${focus}\n【课堂表现】${performance}`
  const sections = h.context.parseFeedbackReportSections(feedback)
  assert.equal(sections.subject, '数学')
  assert.equal(sections.courseContent, courseContent)
  assert.equal(sections.studyFocus, focus)
  assert.equal(sections.performance, performance)
  const html = h.render({ feedback })
  const focusHtml = html.split('<h3>【核心重点】</h3>')[1].split('</section>')[0]
  const performanceHtml = html.split('<h3>【课堂表现】</h3>')[1].split('</section>')[0]
  assert.match(focusHtml, /1、【定义域】/)
  assert.match(focusHtml, /12、【定义域】.*第 12 项条件核验/)
  assert.equal((focusHtml.match(/【定义域】/g) || []).length, 12)
  assert.match(performanceHtml, /【待巩固】.*【取值范围】.*最后一段课堂表现/)
  assert.doesNotMatch(performanceHtml, /研究【定义域】|条件核验|数学/)
})

test('known headings must start a line while ordinary bracketed text remains intact in unheaded feedback', () => {
  const h = harness()
  const text = '今天复习【定义域】，并讨论表格中“【课堂表现】”的填写方法。\n【注意事项】保留每一步限制条件。'
  const parsed = h.context.parseFeedbackReportSections(text)
  assert.equal(parsed.performance, text)
  assert.equal(parsed.courseContent, '')
  const markdown = h.context.parseFeedbackReportSections('**【课堂内容】**：函数定义域。\n### 【核心重点】\n1、保留【限制条件】。\n【学生表现】表达清晰。')
  assert.equal(markdown.courseContent, '函数定义域。')
  assert.equal(markdown.studyFocus, '1、保留【限制条件】。')
  assert.equal(markdown.performance, '表达清晰。')
})

test('image report rows remain tied to returned student identities and never borrow another chapter result by position', () => {
  const h = harness()
  const received = h.context.normalizeGeneratedFeedbacksForPayload([
    { studentId: 'foreign-id', name: '合成学生', feedback: '第10讲双曲线', templateFields: { courseContent: '后面的章节' } },
    { studentId: 's1', name: '合成学生', feedback: '第04讲直线综合', templateFields: { courseContent: '直线方程' } }
  ], h.payload)
  assert.equal(received.length, 1)
  assert.equal(received[0].studentId, 's1')
  assert.equal(received[0].templateFields.courseContent, '直线方程')
})

test('existing image snapshots keep empty title and homework and their original course note after form edits', () => {
  const h = harness()
  const payload = {
    ...h.payload, lessonDate: '2026-10-04', lessonTitle: '', homework: '',
    courseNote: '按直线的一般式讨论两线的位置关系。'
  }
  enablePreview(h, payload, [{
    studentId: 's1', name: '合成学生', feedback: '合成学生能够根据斜率判断直线平行。',
    templateFields: { courseKnowledgePoint: '1、平行与垂直的判定条件。' }
  }])
  h.context.renderImageReport()
  const before = h.els.imageReportPreview.innerHTML
  assert.match(before, /按直线的一般式讨论两线的位置关系/)
  assert.doesNotMatch(before, /双曲线|课程主题：|【课后作业】|后来切换/)
  h.els.lessonTitleInput.value = '又改成第12讲抛物线'
  h.els.homeworkInput.value = '抛物线作业'
  h.els.courseNoteInput.value = '抛物线的新备注'
  h.context.renderImageReport()
  assert.equal(h.els.imageReportPreview.innerHTML, before)
})

test('multi-student images retain their own names and lesson snapshot when the active mode or profile changes', () => {
  const h = harness()
  const payload = {
    ...h.payload, lessonDate: '2026-10-04', homework: '完成直线综合第1题。',
    students: [{ id: 's1', name: '合成甲' }, { id: 's2', name: '合成乙' }]
  }
  enablePreview(h, payload, payload.students.map((student) => ({
    studentId: student.id, name: student.name,
    feedback: `【课程内容】直线综合。\n【学习重点】斜率与距离。\n【课堂表现】${student.name}能够掌握本课方法。`
  })))
  h.context.renderImageReport()
  const before = h.els.imageReportPreview.innerHTML
  assert.match(before, /学生：合成甲/)
  assert.match(before, /学生：合成乙/)
  assert.match(before, /课程主题：第04讲 直线综合/)
  assert.match(before, /完成直线综合第1题/)
  h.state.mode = 'oneOnOne'
  h.els.lessonTitleInput.value = '当前另一个科目'
  h.els.homeworkInput.value = '当前另一个作业'
  h.context.renderImageReport()
  assert.equal(h.els.imageReportPreview.innerHTML, before)
})

test('one-to-one image identity comes from the generated student rather than the currently selected profile', () => {
  const h = harness()
  h.state.mode = 'oneOnOne'
  const payload = { ...h.payload, mode: 'oneOnOne', className: '原学生 一对一', lessonDate: '2026-10-04' }
  enablePreview(h, payload, [{
    studentId: 's1', name: '合成学生', feedback: '【课堂内容】直线综合。\n【学习重点】斜率。\n【课堂表现】本次表现认真。'
  }])
  h.context.renderImageReport()
  assert.match(h.els.imageReportPreview.innerHTML, /学生：合成学生/)
  assert.doesNotMatch(h.els.imageReportPreview.innerHTML, /后来切换的学生/)
})
