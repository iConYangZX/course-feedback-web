'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const http = require('node:http')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { setTimeout: pause } = require('node:timers/promises')

test('public edition retains login, account isolation, limits and class category persistence without personal routes', { timeout: 90000 }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'public-edition-'))
  const password = 'synthetic-password-only'
  const users = ['alpha', 'beta'].map(id => ({ id: `synthetic-${id}`, username: id, active: true,
    role: 'user', dailyLimit: 1, passwordSalt: id,
    passwordHash: crypto.scryptSync(password, id, 32).toString('hex') }))
  await Promise.all(Object.entries({ 'accounts.json': { users }, 'usage.json': {},
    'feedback-data.json': { owners: {} }, 'materials.json': { items: [] }
  }).map(([name, value]) => fs.writeFile(path.join(directory, name), JSON.stringify(value))))
  const probe = http.createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  const child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(port), DATA_DIR: directory, DATABASE_URL: '',
      PUBLIC_MODE: 'true', PERSONAL_MODE: 'false', SESSION_SECRET: 'synthetic-session-only',
      AI_PROVIDER: 'custom', CUSTOM_API_KEY: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '',
      HTTPS_PROXY: '', HTTP_PROXY: '', ALL_PROXY: '', NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const ended = once(child, 'exit'); child.kill('SIGTERM'); await ended
    }
    await fs.rm(directory, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${port}`
  let ready = false
  for (let attempt = 0; attempt < 600; attempt++) {
    if (child.exitCode !== null) throw new Error(`Isolated public server exited: ${output}`)
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(500) })
      if (res.ok) { ready = true; break }
    } catch {}
    await pause(50)
  }
  assert.equal(ready, true, output)
  const request = (route, cookie = '', options = {}) => fetch(`${base}${route}`, {
    ...options, headers: { ...(cookie ? { cookie } : {}), ...options.headers }
  })
  assert.equal((await request('/api/feedback-data')).status, 401)
  assert.equal((await request('/api/chatgpt/status')).status, 404)
  assert.equal((await request('/api/chatgpt/login')).status, 404)
  const health = await (await request('/api/health')).json()
  assert.equal(health.personalMode, false)
  assert.equal(health.publicMode, true)
  const config = await (await request('/api/config')).json()
  assert.equal(config.publicMode, true)
  assert.equal(config.apiKey, undefined)
  const cookies = []
  for (const user of users) {
    const res = await request('/api/access/login', '', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: user.username, password }) })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).dailyLimit, 1)
    cookies.push(res.headers.get('set-cookie').split(';')[0])
  }
  const [alpha, beta] = cookies
  const klass = { id: 'same-class-id', name: '仅甲账号班级', classCategory: 'fullTime',
    students: [{ id: 's1', name: '虚构学生', remark: '仅甲备注' }] }
  const put = await request('/api/feedback-data', alpha, { method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ classes: [klass] }) })
  assert.equal(put.status, 200)
  assert.equal((await put.json()).data.classes[0].classCategory, 'fullTime')
  const mine = await (await request('/api/feedback-data', alpha)).json()
  const other = await (await request('/api/feedback-data', beta)).json()
  assert.notEqual(mine.ownerId, other.ownerId)
  assert.equal(other.data.classes.length, 0)
  assert.equal((await request('/api/admin/users', beta)).status, 403)
  assert.equal((await request('/api/config', alpha, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403)
  const generate = async cookie => {
    const form = new FormData()
    form.set('payload', JSON.stringify({ generationRequestId: 'same-logical-id', mode: 'class', feedbackScope: 'individual',
      lessonTitle: '合成验收', courseNote: '合成资料', students: klass.students }))
    const res = await request('/api/generate-feedback', cookie, { method: 'POST', body: form })
    return { status: res.status, body: await res.json() }
  }
  const first = await generate(alpha)
  assert.equal(first.body.demo, true) // No actual upstream or account quota used.
  assert.equal(first.body.usage.used, 1)
  const replay = await generate(alpha)
  assert.equal(replay.body.usage.used, 1)
  const independent = await generate(beta)
  assert.equal(independent.body.usage.used, 1)
  const status = await (await request('/api/access/status', beta)).json()
  assert.equal(status.usage.remaining, 0)
  assert.equal((await request('/api/feedback-data', beta)).status, 200)
})
