'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

test('opening teaching data preserves imported student remarks and keywords through a server round trip', () => {
  const browser = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8')
  const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')
  const body = browser.slice(browser.indexOf('function mergePrimaryIntoTeachingData()'), browser.indexOf('\nfunction renderTeachingPanel()'))
  const categoryHelper = browser.match(/^function getClassCategory\([^\n]*\) \{[\s\S]*?^\}/m)[0]
  const student = { id: 'student-1', name: '合成学生', remark: '需要书写完整步骤', keywords: '主动发言', performance: '表现良好' }
  const state = { classes: [{ id: 'class-1', name: '合成班级', grade: '高二', classCategory: 'fullTime', students: [student] }], oneProfiles: [], teaching: { data: { classes: [], oneProfiles: [] } } }
  new Function('state', `${categoryHelper}\n${body}; mergePrimaryIntoTeachingData()`)(state)
  assert.equal(state.teaching.data.classes[0].classCategory, 'fullTime')
  const declarations = [...server.matchAll(/^((?:async )?function (\w+)\([^\n]*\) \{[\s\S]*?^\})/gm)]
    .filter(match => ['normalizeFeedbackStudents', 'trim'].includes(match[2])).map(match => match[1]).join('\n')
  const normalize = new Function(`${declarations};return normalizeFeedbackStudents`)()
  assert.deepEqual(normalize(state.teaching.data.classes[0].students), [student])
})
