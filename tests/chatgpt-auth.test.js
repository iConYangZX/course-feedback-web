'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { createChatGPTAuth, normalizeChatGPTAuthError } = require('../lib/chatgpt-auth')
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...keys.publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' }
const issuer = 'https://auth.openai.com'
const resource = 'https://api.openai.com/v1'
const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
function jwt(claims, headerChanges = {}, privateKey = keys.privateKey) {
  const a = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-key', ...headerChanges })).toString('base64url')
  const b = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${a}.${b}.${crypto.sign('sha256', Buffer.from(`${a}.${b}`), privateKey).toString('base64url')}`
}
function json(value, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }) }
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'teaching-chatgpt-auth-'))
  const dataDir = path.join(root, 'private-auth')
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const mock = { calls: [], claims: {}, tokenScope: scope, refreshScope: scope, grantError: null, refreshError: null, refreshCount: 0, revokeFailure: false, models: [{ slug: 'allowed-first', display_name: 'First Model', visibility: 'list' }, { slug: 'hidden', display_name: 'Hidden', visibility: 'hide' }, { slug: 'allowed-next', display_name: 'Next Model', visibility: 'list' }] }
  const fetchImpl = async (url, options = {}) => {
    mock.calls.push({ url, options })
    const form = new URLSearchParams(options.body || '')
    if (url.endsWith('/.well-known/openid-configuration')) return json({ issuer, jwks_uri: `${issuer}/.well-known/jwks.json`, revocation_endpoint: `${issuer}/oauth/revoke` })
    if (url.endsWith('/.well-known/jwks.json')) return json({ keys: [jwk] })
    if (url.endsWith('/oauth/token') && form.get('grant_type') === 'authorization_code') {
      if (mock.grantError) return json({ error: mock.grantError }, 400)
      const claims = { iss: issuer, aud: 'oaiapp_test', sub: 'subject-one', email: 'teacher@example.com', exp: Math.floor(Date.now() / 1000) + 3600, nonce: mock.nonce, ...mock.claims }
      return json({ access_token: 'access-secret', refresh_token: 'refresh-secret', id_token: jwt(claims, mock.header, mock.privateKey), token_type: 'Bearer', expires_in: mock.expiresIn || 3600, scope: mock.tokenScope, earliest_refresh_at: mock.earliestRefresh })
    }
    if (url.endsWith('/oauth/token') && form.get('grant_type') === 'refresh_token') {
      mock.refreshCount++
      if (mock.refreshWait) await mock.refreshWait
      if (mock.refreshError) return json({ error: mock.refreshError }, mock.refreshStatus || 400)
      return json({ access_token: `refreshed-access-${mock.refreshCount}`, refresh_token: `refreshed-refresh-${mock.refreshCount}`, token_type: 'Bearer', expires_in: 3600, ...(mock.refreshScope === undefined ? {} : { scope: mock.refreshScope }) })
    }
    if (url === `${resource}/models`) return mock.modelError ? json({ error: { code: mock.modelError } }, mock.modelStatus || 403) : json({ models: mock.models })
    if (url.endsWith('/oauth/revoke')) return new Response('', { status: mock.revokeFailure ? 503 : 200 })
    throw new Error(`Unexpected test request: ${url}`)
  }
  const options = { dataDir, redirectUri: 'http://127.0.0.1:54890/auth/callback', fetchImpl }
  const auth = createChatGPTAuth(options)
  async function begin(extra) {
    const url = new URL(await auth.startAuthorization(extra))
    mock.nonce = url.searchParams.get('nonce')
    return url
  }
  async function login() {
    const url = await begin()
    return auth.handleCallback({ state: url.searchParams.get('state'), code: 'once-only-code', client_id: 'oaiapp_test' })
  }
  return { auth, mock, begin, login, options, dataDir, statePath: path.join(dataDir, 'connection.json') }
}

test('initial authorization uses official endpoint, independent PKCE, correct scopes and stable private host identity', async t => {
  const f = await fixture(t)
  const first = await f.begin()
  const second = await f.begin({ consent: true })
  assert.equal(first.origin + first.pathname, `${issuer}/api/accounts/authorize`)
  assert.equal(first.searchParams.get('client_id'), 'dynamic_agent_client')
  assert.equal(first.searchParams.get('agent_name_hint'), 'Course Feedback Personal')
  assert.equal(first.searchParams.get('redirect_uri'), f.options.redirectUri)
  assert.equal(first.searchParams.get('resource'), resource)
  assert.equal(first.searchParams.get('scope'), scope)
  assert.equal(first.searchParams.get('code_challenge_method'), 'S256')
  assert.match(first.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/)
  for (const key of ['state', 'nonce', 'code_challenge']) assert.notEqual(first.searchParams.get(key), second.searchParams.get(key))
  assert.equal(first.searchParams.get('ext_agent_host_id'), second.searchParams.get('ext_agent_host_id'))
  assert.equal(second.searchParams.get('prompt'), 'consent')
  assert.equal((await fs.stat(f.dataDir)).mode & 0o777, 0o700)
  assert.equal((await fs.stat(f.statePath)).mode & 0o777, 0o600)
  const restarted = createChatGPTAuth(f.options)
  assert.equal(new URL(await restarted.startAuthorization()).searchParams.get('ext_agent_host_id'), first.searchParams.get('ext_agent_host_id'))
})

test('valid signed callback stores secrets locally and public status never exposes credentials', async t => {
  const f = await fixture(t)
  const status = await f.login()
  assert.equal(status.connected, true)
  assert.equal(status.planEnabled, true)
  assert.equal(status.email, 'teacher@example.com')
  assert.match(status.accountId, /^[a-f0-9]{64}$/)
  assert.equal((await createChatGPTAuth(f.options).getStatus()).accountId, status.accountId, 'result cache identity remains stable after restart')
  const serialized = JSON.stringify(status)
  assert.doesNotMatch(serialized, /access-secret|refresh-secret|id_token|client_id|subject-one/)
  assert.equal(await f.auth.getAccessToken(), 'access-secret')
  const request = f.mock.calls.find(call => call.url.endsWith('/oauth/token'))
  const form = new URLSearchParams(request.options.body)
  assert.equal(form.get('client_id'), 'oaiapp_test')
  assert.equal(form.get('redirect_uri'), f.options.redirectUri)
  assert.equal(form.get('resource'), resource)
  assert.equal(form.has('client_secret'), false)
  const saved = JSON.parse(await fs.readFile(f.statePath, 'utf8'))
  assert.equal(saved.refresh_token, 'refresh-secret')
  assert.equal(saved.subject, 'subject-one')
  assert.equal(status.accountId, crypto.createHash('sha256').update(JSON.stringify([saved.issuer, saved.subject])).digest('hex'))
  const challenge = crypto.createHash('sha256').update(form.get('code_verifier')).digest('base64url')
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/)
  const returning = await f.begin()
  assert.equal(returning.searchParams.get('client_id'), 'oaiapp_test')
  assert.equal(returning.searchParams.has('agent_name_hint'), false)
  assert.equal(returning.searchParams.get('id_token_hint'), saved.id_token)
})

test('state mismatch cannot exchange codes or overwrite an active connection; denial consumes attempt', async t => {
  const f = await fixture(t)
  await f.login()
  const start = await f.begin()
  const before = f.mock.calls.length
  await assert.rejects(f.auth.handleCallback({ state: 'attacker-state', code: 'bad' }), { code: 'CHATGPT_STATE_INVALID' })
  assert.equal(f.mock.calls.length, before)
  await assert.rejects(f.auth.handleCallback({ state: start.searchParams.get('state'), error: 'access_denied' }), { code: 'CHATGPT_ACCESS_DENIED' })
  assert.equal(await f.auth.getAccessToken(), 'access-secret')
  await assert.rejects(f.auth.handleCallback({ state: start.searchParams.get('state'), code: 'replay' }), { code: 'CHATGPT_STATE_INVALID' })
})

test('issued client mapping survives expired authorization code and reauthorization omits dynamic registration', async t => {
  const f = await fixture(t)
  f.mock.grantError = 'invalid_grant'
  await assert.rejects(f.login(), { code: 'CHATGPT_EXCHANGE_FAILED' })
  const retry = await f.begin()
  assert.equal(retry.searchParams.get('client_id'), 'oaiapp_test')
  assert.equal(retry.searchParams.has('agent_name_hint'), false)
  assert.equal((await f.auth.getStatus()).connected, false)
})

test('initial callback requires issued client ID and returning callback cannot replace it', async t => {
  const f = await fixture(t)
  let start = await f.begin()
  await assert.rejects(f.auth.handleCallback({ state: start.searchParams.get('state'), code: 'valid' }), { code: 'CHATGPT_CLIENT_INVALID' })
  await f.login()
  start = await f.begin()
  await assert.rejects(f.auth.handleCallback({ state: start.searchParams.get('state'), code: 'valid', client_id: 'oaiapp_other' }), { code: 'CHATGPT_CLIENT_INVALID' })
  assert.equal(await f.auth.getAccessToken(), 'access-secret')
  start = await f.begin()
  assert.equal((await f.auth.handleCallback({ state: start.searchParams.get('state'), code: 'valid' })).connected, true)
})

for (const [name, claims] of [
  ['issuer', { iss: 'https://attacker.example' }], ['audience', { aud: 'oaiapp_other' }],
  ['nonce', { nonce: 'different' }], ['expiry', { exp: 1 }], ['subject', { sub: '' }],
  ['multiple audience without authorized party', { aud: ['oaiapp_test', 'another'] }],
  ['future not-before', { nbf: 9999999999 }]
]) test(`callback rejects an invalid ${name} without storing tokens`, async t => {
  const f = await fixture(t)
  f.mock.claims = claims
  await assert.rejects(f.login(), { code: 'CHATGPT_IDENTITY_INVALID' })
  assert.equal((await f.auth.getStatus()).connected, false)
  assert.doesNotMatch(await fs.readFile(f.statePath, 'utf8'), /access-secret|refresh-secret/)
})

test('signature substitution and unsafe JWT algorithms are rejected', async t => {
  const f = await fixture(t)
  f.mock.privateKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  await assert.rejects(f.login(), { code: 'CHATGPT_IDENTITY_INVALID' })
  f.mock.privateKey = undefined
  f.mock.header = { alg: 'none' }
  await assert.rejects(f.login(), { code: 'CHATGPT_IDENTITY_INVALID' })
})

test('reauthorization cannot silently replace a different account with the same email', async t => {
  const f = await fixture(t)
  await f.login()
  f.mock.claims = { sub: 'different-subject', email: 'teacher@example.com' }
  await assert.rejects(f.login(), { code: 'CHATGPT_ACCOUNT_MISMATCH' })
  assert.equal(await f.auth.getAccessToken(), 'access-secret')
})

test('identity-only consent never enables member inference based on callback scope', async t => {
  const f = await fixture(t)
  f.mock.tokenScope = 'openid email profile'
  const start = await f.begin()
  const status = await f.auth.handleCallback({ state: start.searchParams.get('state'), code: 'valid', client_id: 'oaiapp_test', scope })
  assert.equal(status.connected, true)
  assert.equal(status.planEnabled, false)
  await assert.rejects(f.auth.getAccessToken(), { code: 'CHATGPT_PLAN_PERMISSION', nonRetryable: true })
  assert.equal(f.mock.calls.some(call => call.url.endsWith('/models')), false)
})

test('model discovery preserves visible server order, selects default, validates selection and persists it', async t => {
  const f = await fixture(t)
  await f.login()
  assert.deepEqual((await f.auth.listModels()).map(model => model.slug), ['allowed-first', 'allowed-next'])
  assert.equal((await f.auth.getStatus()).model, 'allowed-first')
  await f.auth.selectModel('allowed-next')
  assert.equal((await createChatGPTAuth(f.options).getStatus()).model, 'allowed-next')
  await assert.rejects(f.auth.selectModel('hidden'), { code: 'CHATGPT_MODEL_INVALID' })
  f.mock.models = [f.mock.models[0]]
  await f.auth.listModels()
  assert.equal((await f.auth.getStatus()).model, 'allowed-first')
  const request = f.mock.calls.find(call => call.url.endsWith('/models'))
  assert.equal(request.options.headers.Authorization, 'Bearer access-secret')
})

test('concurrent refreshes rotate exactly once, omit scope, and preserve grant when scope is omitted', async t => {
  const f = await fixture(t)
  f.mock.expiresIn = 1
  f.mock.refreshScope = undefined
  await f.login()
  const tokens = await Promise.all(Array.from({ length: 10 }, () => f.auth.getAccessToken()))
  assert.deepEqual(new Set(tokens), new Set(['refreshed-access-1']))
  assert.equal(f.mock.refreshCount, 1)
  const form = new URLSearchParams(f.mock.calls.find(call => new URLSearchParams(call.options.body).get('grant_type') === 'refresh_token').options.body)
  assert.equal(form.get('client_id'), 'oaiapp_test')
  assert.equal(form.get('refresh_token'), 'refresh-secret')
  assert.equal(form.get('resource'), resource)
  assert.equal(form.has('scope'), false)
  const saved = JSON.parse(await fs.readFile(f.statePath, 'utf8'))
  assert.equal(saved.refresh_token, 'refreshed-refresh-1')
  assert.equal(saved.scopes.includes('chatgpt.tokens.use.direct'), true)
  assert.equal((await fs.stat(f.statePath)).mode & 0o777, 0o600)
})

test('separate managers serialize rotating credentials using the local file lock', async t => {
  const f = await fixture(t)
  f.mock.expiresIn = 1
  await f.login()
  const other = createChatGPTAuth(f.options)
  await other.getStatus()
  const tokens = await Promise.all([f.auth.getAccessToken(), other.getAccessToken()])
  assert.deepEqual(tokens, ['refreshed-access-1', 'refreshed-access-1'])
  assert.equal(f.mock.refreshCount, 1)
})

test('earliest_refresh_at prevents premature rotation while the access token is still valid', async t => {
  const f = await fixture(t)
  f.mock.expiresIn = 30
  f.mock.earliestRefresh = Math.floor(Date.now() / 1000) + 20
  await f.login()
  assert.equal(await f.auth.getAccessToken(), 'access-secret')
  assert.equal(f.mock.refreshCount, 0)
})

test('terminal refresh error clears tokens, retains registration, and requires sign-in', async t => {
  const f = await fixture(t)
  f.mock.expiresIn = 1
  f.mock.refreshError = 'refresh_token_reused'
  await f.login()
  await assert.rejects(f.auth.getAccessToken(), { code: 'CHATGPT_SIGN_IN_REQUIRED' })
  const status = await f.auth.getStatus()
  assert.equal(status.connected, false)
  const saved = JSON.parse(await fs.readFile(f.statePath, 'utf8'))
  assert.equal(saved.client_id, 'oaiapp_test')
  assert.equal(saved.access_token, undefined)
  assert.equal(saved.refresh_token, undefined)
  assert.equal(saved.id_token, undefined)
})

test('temporary refresh outage retains credentials and removed permission blocks subsequent inference', async t => {
  const f = await fixture(t)
  f.mock.expiresIn = 1
  f.mock.refreshError = 'server_error'
  f.mock.refreshStatus = 503
  await f.login()
  await assert.rejects(f.auth.getAccessToken(), { code: 'CHATGPT_SERVICE_ERROR' })
  assert.equal(JSON.parse(await fs.readFile(f.statePath, 'utf8')).refresh_token, 'refresh-secret')
  f.mock.refreshError = null
  f.mock.refreshScope = 'openid email'
  await assert.rejects(f.auth.getAccessToken(), { code: 'CHATGPT_PLAN_PERMISSION' })
  assert.equal((await f.auth.getStatus()).planEnabled, false)
})

test('logout revokes renewable session, clears every credential and retains client and host identity', async t => {
  const f = await fixture(t)
  await f.login()
  await f.auth.listModels()
  const before = JSON.parse(await fs.readFile(f.statePath, 'utf8'))
  const result = await f.auth.logout()
  assert.equal(result.connected, false)
  assert.equal(result.revocationConfirmed, true)
  const revoke = f.mock.calls.find(call => call.url.endsWith('/oauth/revoke'))
  assert.equal(new URLSearchParams(revoke.options.body).get('token'), 'refresh-secret')
  assert.equal(new URLSearchParams(revoke.options.body).get('token_type_hint'), 'refresh_token')
  const saved = JSON.parse(await fs.readFile(f.statePath, 'utf8'))
  assert.equal(saved.client_id, before.client_id)
  assert.equal(saved.ext_agent_host_id, before.ext_agent_host_id)
  assert.equal(saved.subject, before.subject)
  for (const name of ['access_token', 'refresh_token', 'id_token']) assert.equal(saved[name], undefined)
  assert.deepEqual(saved.models, [])
  assert.equal(new URL(await f.auth.startAuthorization()).searchParams.has('id_token_hint'), false)
})

test('failed revocation clears local tokens and clearly reports unconfirmed remote revocation', async t => {
  const f = await fixture(t)
  await f.login()
  f.mock.revokeFailure = true
  const result = await f.auth.logout()
  assert.equal(result.revocationConfirmed, false)
  assert.match(result.warning, /未确认远程授权/)
  assert.equal(result.connected, false)
  assert.equal(f.mock.calls.filter(call => call.url.endsWith('/oauth/revoke')).length, 2)
})

test('unsafe callbacks and credential symlinks are refused', async t => {
  const f = await fixture(t)
  for (const redirectUri of ['http://localhost:54890/auth/callback', 'http://0.0.0.0/auth/callback', 'https://example.com/auth/callback', 'http://127.0.0.1/callback']) assert.throws(() => createChatGPTAuth({ ...f.options, redirectUri }), TypeError)
  await f.auth.getStatus()
  const unrelated = path.join(path.dirname(f.dataDir), 'unrelated.json')
  await fs.writeFile(unrelated, '{"secret":"unrelated"}')
  await fs.unlink(f.statePath)
  await fs.symlink(unrelated, f.statePath)
  await assert.rejects(createChatGPTAuth(f.options).getStatus(), { code: 'CHATGPT_STORAGE_ERROR' })
  assert.equal(await fs.readFile(unrelated, 'utf8'), '{"secret":"unrelated"}')
})

test('subscription quota and permission failures stay explicit and never suggest a paid fallback', () => {
  const quota = normalizeChatGPTAuthError({ error: { code: 'subscription_sharing_usage_limit_exceeded' } }, 429)
  assert.equal(quota.code, 'CHATGPT_USAGE_LIMIT')
  assert.equal(quota.nonRetryable, true)
  assert.match(quota.message, /不会自动切换到付费 API/)
  const permission = normalizeChatGPTAuthError({ error: { code: 'chatpass_v2_scope_not_authorized' } }, 403)
  assert.equal(permission.code, 'CHATGPT_PLAN_PERMISSION')
})

test('logout during refresh revokes the replacement token and blocks new auth or inference', async t => {
  const f = await fixture(t)
  f.mock.expiresIn = 1
  let finishRefresh
  f.mock.refreshWait = new Promise(resolve => { finishRefresh = resolve })
  await f.login()
  const refresh = f.auth.getAccessToken()
  while (f.mock.refreshCount === 0) await new Promise(resolve => setTimeout(resolve, 1))
  const logout = f.auth.logout()
  await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(f.auth.getAccessToken(), { code: 'CHATGPT_SESSION_BUSY' })
  await assert.rejects(f.auth.startAuthorization(), { code: 'CHATGPT_SESSION_BUSY' })
  await assert.rejects(f.auth.handleCallback({ state: 'ignored' }), { code: 'CHATGPT_SESSION_BUSY' })
  finishRefresh()
  assert.equal(await refresh, 'refreshed-access-1')
  assert.equal((await logout).revocationConfirmed, true)
  const revoke = f.mock.calls.find(call => call.url.endsWith('/oauth/revoke'))
  assert.equal(new URLSearchParams(revoke.options.body).get('token'), 'refreshed-refresh-1')
  assert.equal((await f.auth.getStatus()).connected, false)
})
