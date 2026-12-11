#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawn, execFileSync } = require('node:child_process')
process.umask(0o077)
const root = path.resolve(__dirname, '..')
const home = path.join(os.homedir(), 'Library', 'Application Support', 'Course Feedback Personal')
const port = 5188
const origin = `http://127.0.0.1:${port}`

async function health() {
  try {
    const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1500) })
    if (!response.ok) return { occupied: true }
    const data = await response.json()
    return { occupied: true, ready: data.personalMode === true && data.ok === true }
  } catch (error) {
    return { occupied: error.name === 'TimeoutError' }
  }
}

function systemProxy() {
  if (process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY) return {}
  try {
    const settings = execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8' })
    const value = (key) => (settings.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm')) || [])[1]
    if (value('HTTPSEnable') === '1' && /^[\w.:-]+$/.test(value('HTTPSProxy') || '') && /^\d+$/.test(value('HTTPSPort') || '')) {
      return { HTTPS_PROXY: `http://${value('HTTPSProxy')}:${value('HTTPSPort')}` }
    }
  } catch {}
  return {}
}

async function main() {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  fs.chmodSync(home, 0o700)
  let state = await health()
  if (state.occupied && !state.ready) throw new Error('个人版启动端口正在被其他程序使用，请关闭占用 5188 端口的程序后重试。')
  if (!state.ready) {
    const log = fs.openSync(path.join(home, 'server.log'), 'a', 0o600)
    const child = spawn(process.execPath, [path.join(root, 'server.js')], {
      cwd: root, detached: true, stdio: ['ignore', log, log],
      env: { ...process.env, ...systemProxy(), PERSONAL_MODE: 'true', PORT: String(port),
        PUBLIC_MODE: 'false', DATABASE_URL: '', AI_PROVIDER: 'chatgpt',
        OPENAI_API_KEY: '', CUSTOM_API_KEY: '', DEEPSEEK_API_KEY: '' }
    })
    fs.closeSync(log)
    fs.writeFileSync(path.join(home, 'server.pid'), String(child.pid), { mode: 0o600 })
    child.unref()
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      state = await health()
      if (state.ready) break
    }
    if (!state.ready) throw new Error(`个人版未能启动，请检查 ${path.join(home, 'server.log')}`)
  }
  if (!process.argv.includes('--no-open')) spawn('/usr/bin/open', [origin], { detached: true, stdio: 'ignore' }).unref()
  console.log(`教学系统个人版已启动：${origin}`)
}

main().catch((error) => { console.error(error.message); process.exitCode = 1 })
