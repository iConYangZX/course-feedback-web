'use strict'

// Official Sign in with ChatGPT: credentials stay in this local server, never in browser storage.
const fs = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')

const ISSUER = 'https://auth.openai.com'
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`
const RESOURCE = 'https://api.openai.com/v1'
const PLAN_SCOPE = 'chatgpt.tokens.use.direct'
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`
const TERMINAL_REFRESH_ERRORS = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'])
const USAGE_URL = 'https://chatgpt.com/settings/usage'

class ChatGPTAuthError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'ChatGPTAuthError'
    this.code = code.startsWith('CHATGPT_') ? code : `CHATGPT_${code}`
    this.status = status
    this.statusCode = status
    this.nonRetryable = true
  }
}

function authError(code, message, status) { return new ChatGPTAuthError(code, message, status) }
function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}
function parseScopes(value) { return typeof value === 'string' ? [...new Set(value.split(/\s+/).filter(Boolean))] : [] }
function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function expiredAt(record) { return Date.parse(record.saved_at || '') + Number(record.expires_in || 0) * 1000 }
function refreshAllowedAt(value) {
  if (typeof value === 'number') return value > 1e12 ? value : value * 1000
  if (typeof value === 'string') return /^\d+(\.\d+)?$/.test(value) ? refreshAllowedAt(Number(value)) : Date.parse(value)
  return 0
}
function apiError(payload, status) {
  const code = typeof payload?.error === 'string' ? payload.error : payload?.error?.code || payload?.code || ''
  const known = {
    subscription_sharing_user_not_eligible: ['NOT_ELIGIBLE', '当前 ChatGPT 账号尚不支持在个人版中使用会员额度。请到 ChatGPT 查看账号资格。', 403],
    subscription_sharing_usage_limit_exceeded: ['USAGE_LIMIT', 'ChatGPT 可用额度已达到上限，请到 ChatGPT 用量设置查看。个人版不会自动切换到付费 API。', 429],
    subscription_sharing_usage_unavailable: ['USAGE_UNAVAILABLE', 'ChatGPT 用量服务暂时不可用，请稍后重试。', 503],
    subscription_sharing_user_unavailable: ['UNAVAILABLE', 'ChatGPT 服务暂时不可用，请稍后重试。', 503],
    subscription_sharing_invalid_user: ['SIGN_IN_REQUIRED', 'ChatGPT 登录已失效，请重新连接。', 401],
    chatpass_v2_scope_not_authorized: ['PLAN_PERMISSION', '尚未授权使用 ChatGPT 会员额度，请重新连接并允许会员用量。', 403],
    chatpass_v2_invalid_authorization_context: ['PLAN_PERMISSION', 'ChatGPT 会员用量授权不可用，请重新连接。', 403],
    subscription_sharing_unsupported_capability: ['UNSUPPORTED', '当前 ChatGPT 连接不支持这项功能。', 400],
    subscription_sharing_route_not_supported: ['UNSUPPORTED', '当前 ChatGPT 连接不支持此请求入口。', 403]
  }
  if (known[code]) return authError(...known[code])
  if (status === 401) return authError('SIGN_IN_REQUIRED', 'ChatGPT 登录已失效，请重新连接。', 401)
  if (status === 429) return authError('USAGE_LIMIT', 'ChatGPT 当前用量已受限，请查看用量设置后再试。', 429)
  return authError('SERVICE_ERROR', 'ChatGPT 连接暂时不可用，请稍后重试。', status >= 500 ? 503 : 502)
}

function createChatGPTAuth({ dataDir, redirectUri, fetchImpl = global.fetch, appName = 'Course Feedback Personal' } = {}) {
  if (!path.isAbsolute(dataDir || '')) throw new TypeError('ChatGPT credential dataDir must be absolute')
  const callback = new URL(redirectUri)
  if (callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1' || callback.pathname !== '/auth/callback' || callback.search || callback.hash || callback.username || callback.password) {
    throw new TypeError('ChatGPT redirectUri must use http://127.0.0.1:<port>/auth/callback')
  }
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function')
  const statePath = path.join(dataDir, 'connection.json')
  const lockPath = path.join(dataDir, 'refresh.lock')
  let state
  let initializePromise
  let pending
  let refreshPromise
  let metadataPromise
  let jwksCache
  let epoch = 0
  let lastError = null
  let signingOut = false
  let callbackInProgress = false

  async function ensureDirectory() {
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 })
    const stat = await fs.lstat(dataDir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw authError('STORAGE_ERROR', '个人版登录存储目录不安全，请检查本机目录权限。', 500)
    await fs.chmod(dataDir, 0o700)
  }
  async function readSavedState() {
    try {
      // Reject symlinks instead of ever reading an unrelated credential file.
      const handle = await fs.open(statePath, require('node:fs').constants.O_RDONLY | require('node:fs').constants.O_NOFOLLOW)
      try {
        const stat = await handle.stat()
        if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid credential file')
        await handle.chmod(0o600)
        const value = JSON.parse(await handle.readFile('utf8'))
        if (!isObject(value) || typeof value.ext_agent_host_id !== 'string' || !/^urn:uuid:[0-9a-f-]{36}$/i.test(value.ext_agent_host_id)) throw new Error('Invalid host identity')
        if (value.client_id === 'dynamic_agent_client') throw new Error('Invalid registered client')
        return value
      } finally { await handle.close() }
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw authError('STORAGE_ERROR', '个人版登录信息无法安全读取，请检查本机登录存储。', 500)
    }
  }
  async function save(next) {
    await ensureDirectory()
    const temporary = `${statePath}.${crypto.randomUUID()}.tmp`
    let handle
    try {
      handle = await fs.open(temporary, 'wx', 0o600)
      await handle.writeFile(JSON.stringify(next), 'utf8')
      await handle.sync()
      await handle.close()
      handle = null
      await fs.rename(temporary, statePath)
      state = next
    } finally {
      if (handle) await handle.close().catch(() => {})
      await fs.unlink(temporary).catch(() => {})
    }
  }
  async function initialize() {
    if (!initializePromise) initializePromise = (async () => {
      await ensureDirectory()
      state = await readSavedState()
      if (!state) await save({ version: 1, ext_agent_host_id: `urn:uuid:${crypto.randomUUID()}`, models: [], model: '' })
    })().catch(error => { initializePromise = null; throw error })
    await initializePromise
  }
  async function requestJson(url, options = {}) {
    let response
    try {
      response = await fetchImpl(url, { ...options, redirect: 'error', signal: options.signal || AbortSignal.timeout(30000) })
    } catch {
      throw authError('NETWORK_ERROR', '暂时无法连接 ChatGPT，请检查网络后重试。', 503)
    }
    let payload
    try { payload = await response.json() } catch { payload = null }
    return { response, payload }
  }
  function officialEndpoint(value) {
    const url = new URL(value)
    if (url.origin !== ISSUER || url.username || url.password || url.hash) throw new Error('Untrusted OAuth endpoint')
    return url.href
  }
  async function metadata() {
    if (!metadataPromise) metadataPromise = (async () => {
      const { response, payload } = await requestJson(`${ISSUER}/.well-known/openid-configuration`)
      if (!response.ok || payload?.issuer !== ISSUER || !payload.jwks_uri) throw authError('DISCOVERY_ERROR', '无法验证 ChatGPT 登录服务，请稍后重试。', 502)
      try {
        return { issuer: ISSUER, jwks_uri: officialEndpoint(payload.jwks_uri), revocation_endpoint: payload.revocation_endpoint ? officialEndpoint(payload.revocation_endpoint) : null }
      } catch { throw authError('DISCOVERY_ERROR', 'ChatGPT 登录服务地址验证失败。', 502) }
    })().catch(error => { metadataPromise = null; throw error })
    return metadataPromise
  }
  async function verifyIdToken(token, clientId, nonce, { refresh = false } = {}) {
    try {
      if (typeof token !== 'string' || token.length > 65536) throw new Error('Invalid token')
      const parts = token.split('.')
      if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error('Malformed JWT')
      const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
      if (!['RS256', 'ES256'].includes(header.alg) || typeof header.kid !== 'string' || header.crit) throw new Error('Unsupported JWT signature')
      const configuration = await metadata()
      async function loadKeys() {
        const { response, payload } = await requestJson(configuration.jwks_uri)
        if (!response.ok || !Array.isArray(payload?.keys)) throw new Error('Missing verification keys')
        jwksCache = { keys: payload.keys, loadedAt: Date.now() }
      }
      if (!jwksCache || Date.now() - jwksCache.loadedAt > 3600000) await loadKeys()
      let candidates = jwksCache.keys.filter(key => key.kid === header.kid)
      if (candidates.length === 0) { await loadKeys(); candidates = jwksCache.keys.filter(key => key.kid === header.kid) }
      if (candidates.length !== 1) throw new Error('Unknown verification key')
      const jwk = candidates[0]
      if ((jwk.alg && jwk.alg !== header.alg) || (jwk.use && jwk.use !== 'sig') || (jwk.key_ops && !jwk.key_ops.includes('verify'))) throw new Error('Invalid key use')
      if ((header.alg === 'RS256' && jwk.kty !== 'RSA') || (header.alg === 'ES256' && (jwk.kty !== 'EC' || jwk.crv !== 'P-256'))) throw new Error('Invalid key type')
      const key = crypto.createPublicKey({ key: jwk, format: 'jwk' })
      const keyOptions = header.alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key
      if (!crypto.verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), keyOptions, Buffer.from(parts[2], 'base64url'))) throw new Error('Invalid signature')
      const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
      const now = Date.now() / 1000
      if (claims.iss !== ISSUER || !audience.includes(clientId) || (audience.length > 1 && claims.azp !== clientId) || (claims.azp && claims.azp !== clientId)) throw new Error('Invalid issuer or audience')
      if (!Number.isFinite(claims.exp) || claims.exp <= now || (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now + 60))) throw new Error('Expired or premature token')
      if (!refresh && !safeEqual(claims.nonce, nonce)) throw new Error('Invalid nonce')
      if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 1024) throw new Error('Missing subject')
      return claims
    } catch (error) {
      if (error instanceof ChatGPTAuthError && ['CHATGPT_NETWORK_ERROR', 'CHATGPT_DISCOVERY_ERROR'].includes(error.code)) throw error
      throw authError('IDENTITY_INVALID', 'ChatGPT 登录身份验证失败，请重新连接。', 401)
    }
  }
  function publicStatus() {
    const connected = Boolean(state.access_token && (expiredAt(state) > Date.now() || state.refresh_token))
    return {
      connected,
      accountId: connected && state.subject && state.issuer
        ? crypto.createHash('sha256').update(JSON.stringify([state.issuer, state.subject])).digest('hex') : '',
      email: typeof state.email === 'string' ? state.email : '',
      planEnabled: connected && Array.isArray(state.scopes) && state.scopes.includes(PLAN_SCOPE),
      needsSignIn: !connected,
      model: state.model || '',
      models: Array.isArray(state.models) ? state.models.map(model => ({ ...model })) : [],
      usageUrl: USAGE_URL,
      ...(lastError ? { error: { code: lastError.code, message: lastError.message } } : {})
    }
  }
  async function getStatus() { await initialize(); return publicStatus() }
  async function startAuthorization({ consent = false } = {}) {
    await initialize()
    if (signingOut || callbackInProgress) throw authError('SESSION_BUSY', 'ChatGPT 正在更新登录状态，请稍后重试。', 409)
    const verifier = crypto.randomBytes(48).toString('base64url')
    pending = {
      state: crypto.randomBytes(32).toString('base64url'), nonce: crypto.randomBytes(32).toString('base64url'), verifier,
      clientId: state.client_id || '', subject: state.subject || '', issuer: state.issuer || '',
      redirectUri: callback.href, createdAt: Date.now(), epoch
    }
    const params = new URLSearchParams({
      client_id: pending.clientId || 'dynamic_agent_client', ext_agent_host_id: state.ext_agent_host_id,
      response_type: 'code', redirect_uri: pending.redirectUri, scope: SCOPES, resource: RESOURCE,
      state: pending.state, nonce: pending.nonce, code_challenge_method: 'S256',
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url')
    })
    if (!pending.clientId) params.set('agent_name_hint', appName)
    if (pending.clientId && state.id_token) params.set('id_token_hint', state.id_token)
    if (pending.clientId && state.email) params.set('login_hint', state.email)
    if (consent) params.set('prompt', 'consent')
    return `${AUTHORIZE_URL}?${params}`
  }
  function tokenRecord(payload, previous, { refresh = false } = {}) {
    if (!isObject(payload) || typeof payload.access_token !== 'string' || !payload.access_token || payload.token_type?.toLowerCase() !== 'bearer' || !Number.isFinite(payload.expires_in) || payload.expires_in <= 0) {
      throw authError('TOKEN_INVALID', 'ChatGPT 返回的登录信息不完整，请重新连接。', 502)
    }
    if (refresh && (typeof payload.refresh_token !== 'string' || !payload.refresh_token)) throw authError('TOKEN_INVALID', 'ChatGPT 未返回新的续期凭据，请重新连接。', 502)
    const scopes = refresh && payload.scope === undefined ? previous.scopes || [] : parseScopes(payload.scope)
    return {
      ...previous,
      access_token: payload.access_token,
      refresh_token: typeof payload.refresh_token === 'string' ? payload.refresh_token : '',
      token_type: 'Bearer', expires_in: payload.expires_in, scopes, saved_at: new Date().toISOString(),
      earliest_refresh_at: payload.earliest_refresh_at || null,
      id_token: typeof payload.id_token === 'string' ? payload.id_token : previous.id_token || ''
    }
  }
  async function handleCallback(query) {
    await initialize()
    if (signingOut || callbackInProgress) throw authError('SESSION_BUSY', 'ChatGPT 正在更新登录状态，请稍后重试。', 409)
    const attempt = pending
    if (!attempt || Date.now() - attempt.createdAt > 10 * 60 * 1000 || !safeEqual(query?.state, attempt.state)) throw authError('STATE_INVALID', '登录验证已失效，请从个人版重新点击连接 ChatGPT。', 400)
    pending = null // Authorization codes and attempts are one-use, including denial or failed exchanges.
    if (query.error) throw authError(query.error === 'access_denied' ? 'ACCESS_DENIED' : 'AUTHORIZATION_FAILED', query.error === 'access_denied' ? '已取消 ChatGPT 授权，原有连接未受影响。' : 'ChatGPT 授权未完成，请重新连接。', 400)
    const issuedId = attempt.clientId || query.client_id
    if (typeof issuedId !== 'string' || !issuedId || issuedId === 'dynamic_agent_client' || issuedId.length > 512 || (attempt.clientId && query.client_id && query.client_id !== attempt.clientId)) throw authError('CLIENT_INVALID', 'ChatGPT 返回的应用注册信息不匹配，请重新连接。', 400)
    if (typeof query.code !== 'string' || !query.code || query.code.length > 16384) throw authError('CODE_MISSING', 'ChatGPT 登录未返回有效授权，请重新连接。', 400)
    callbackInProgress = true
    try {
    if (refreshPromise) await refreshPromise.catch(() => {})
    if (epoch !== attempt.epoch) throw authError('SESSION_CHANGED', '登录状态已经改变，请重新连接。', 409)
    // Retain a first registration even when a code expires, so a retry reuses the issued client.
    if (!attempt.clientId) await save({ ...state, client_id: issuedId })
    const { response, payload } = await requestJson(TOKEN_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: issuedId, code: query.code, code_verifier: attempt.verifier, redirect_uri: attempt.redirectUri, resource: RESOURCE }).toString()
    })
    if (!response.ok) throw authError('EXCHANGE_FAILED', 'ChatGPT 授权码已失效或交换失败，请重新点击连接。', 400)
    const claims = await verifyIdToken(payload?.id_token, issuedId, attempt.nonce)
    if (attempt.subject && (claims.sub !== attempt.subject || claims.iss !== attempt.issuer)) throw authError('ACCOUNT_MISMATCH', '本次登录的账号与原连接不一致，请使用原 ChatGPT 账号重新连接。', 403)
    if (epoch !== attempt.epoch) throw authError('SESSION_CHANGED', '登录状态已经改变，请重新连接。', 409)
    const next = tokenRecord(payload, { ...state, client_id: issuedId, subject: claims.sub, issuer: claims.iss, email: typeof claims.email === 'string' ? claims.email : '', model: '', models: [] })
    epoch++
    await save(next)
    lastError = null
    return publicStatus()
    } finally { callbackInProgress = false }
  }
  async function withRefreshLock(action) {
    const deadline = Date.now() + 35000
    let lock
    while (!lock) {
      try {
        lock = await fs.open(lockPath, 'wx', 0o600)
        await lock.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }))
      } catch (error) {
        if (error.code !== 'EEXIST') throw authError('STORAGE_ERROR', '无法安全更新 ChatGPT 登录信息。', 500)
        try {
          const stat = await fs.lstat(lockPath)
          if (!stat.isSymbolicLink() && Date.now() - stat.mtimeMs > 120000) { await fs.unlink(lockPath); continue }
        } catch (readError) { if (readError.code === 'ENOENT') continue }
        if (Date.now() >= deadline) throw authError('REFRESH_BUSY', 'ChatGPT 正在更新登录状态，请稍后重试。', 409)
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
    try { return await action() } finally { await lock.close(); await fs.unlink(lockPath).catch(() => {}) }
  }
  function withoutTokens(previous) {
    const clean = { ...previous, models: [], model: '', scopes: [] }
    for (const field of ['access_token', 'refresh_token', 'id_token', 'saved_at', 'expires_in', 'earliest_refresh_at', 'token_type']) delete clean[field]
    return clean
  }
  async function getAccessToken() {
    await initialize()
    if (signingOut || callbackInProgress) throw authError('SESSION_BUSY', 'ChatGPT 正在更新登录状态，请稍后重试。', 409)
    if (!state.access_token) throw authError('SIGN_IN_REQUIRED', '请先连接你的 ChatGPT 账号。', 401)
    if (!state.scopes?.includes(PLAN_SCOPE)) throw authError('PLAN_PERMISSION', '当前只完成了账号登录。请重新连接，并授权使用 ChatGPT 会员额度。', 403)
    const expires = expiredAt(state)
    const earliest = refreshAllowedAt(state.earliest_refresh_at)
    if (expires > Date.now() + 60000 || (earliest > Date.now() && expires > Date.now())) return state.access_token
    if (!state.refresh_token) throw authError('SIGN_IN_REQUIRED', 'ChatGPT 登录已过期，请重新连接。', 401)
    if (earliest > Date.now()) throw authError('REFRESH_NOT_READY', 'ChatGPT 尚未允许更新登录状态，请稍后再试。', 503)
    if (!refreshPromise) refreshPromise = withRefreshLock(async () => {
      const currentEpoch = epoch
      state = await readSavedState() || state
      if (!state.access_token || !state.refresh_token) throw authError('SIGN_IN_REQUIRED', 'ChatGPT 登录已结束，请重新连接。', 401)
      if (!state.scopes?.includes(PLAN_SCOPE)) throw authError('PLAN_PERMISSION', 'ChatGPT 会员用量授权已取消，请重新连接并授权。', 403)
      if (expiredAt(state) > Date.now() + 60000) return state.access_token
      const { response, payload } = await requestJson(TOKEN_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: state.client_id, refresh_token: state.refresh_token, resource: RESOURCE }).toString()
      })
      if (epoch !== currentEpoch) throw authError('SESSION_CHANGED', '登录状态已经改变，请重新连接。', 409)
      if (!response.ok) {
        const code = typeof payload?.error === 'string' ? payload.error : payload?.error?.code
        if (TERMINAL_REFRESH_ERRORS.has(code)) {
          await save(withoutTokens(state))
          lastError = authError('SIGN_IN_REQUIRED', 'ChatGPT 登录已失效，请重新连接。', 401)
          throw lastError
        }
        if (code === 'invalid_client') throw authError('CLIENT_INVALID', 'ChatGPT 应用注册暂不可用，请重新连接或检查注册设置。', 400)
        throw apiError(payload, response.status)
      }
      if (payload?.id_token) {
        const claims = await verifyIdToken(payload.id_token, state.client_id, undefined, { refresh: true })
        if (claims.sub !== state.subject || claims.iss !== state.issuer) throw authError('ACCOUNT_MISMATCH', 'ChatGPT 续期身份与原账号不一致，请重新连接。', 403)
      }
      const next = tokenRecord(payload, state, { refresh: true })
      await save(next)
      lastError = null
      if (!state.scopes.includes(PLAN_SCOPE)) throw authError('PLAN_PERMISSION', 'ChatGPT 会员用量授权已取消，请重新连接并授权。', 403)
      return state.access_token
    }).finally(() => { refreshPromise = null })
    return refreshPromise
  }
  async function listModels() {
    const currentEpoch = epoch
    const token = await getAccessToken()
    const { response, payload } = await requestJson(`${RESOURCE}/models`, { headers: { Authorization: `Bearer ${token}` } })
    if (!response.ok) throw apiError(payload, response.status)
    if (!Array.isArray(payload?.models)) throw authError('MODELS_INVALID', 'ChatGPT 未返回可用模型，请稍后重新连接。', 502)
    const seen = new Set()
    const models = payload.models.filter(model => model?.visibility === 'list' && typeof model.slug === 'string' && model.slug && !seen.has(model.slug) && seen.add(model.slug)).map(model => ({ slug: model.slug, display_name: typeof model.display_name === 'string' ? model.display_name : model.slug }))
    if (!models.length) throw authError('NO_MODELS', '当前 ChatGPT 账号未提供可用模型，请检查会员与授权设置。', 403)
    if (epoch !== currentEpoch) throw authError('SESSION_CHANGED', '登录状态已经改变，请重新连接。', 409)
    await save({ ...state, models, model: models.some(model => model.slug === state.model) ? state.model : models[0].slug })
    return models.map(model => ({ ...model }))
  }
  async function selectModel(slug) {
    await initialize()
    if (typeof slug !== 'string' || !state.models?.some(model => model.slug === slug)) throw authError('MODEL_INVALID', '请选择当前 ChatGPT 账号提供的模型。', 400)
    await save({ ...state, model: slug })
    return publicStatus()
  }
  async function logout() {
    await initialize()
    if (signingOut || callbackInProgress) throw authError('SESSION_BUSY', 'ChatGPT 正在更新登录状态，请稍后重试。', 409)
    signingOut = true
    pending = null
    // Let the in-flight rotation commit before revoking its NEW renewable token.
    // New token readers and authorization attempts are blocked while signing out.
    if (refreshPromise) await refreshPromise.catch(() => {})
    epoch++
    const saved = { ...state }
    let revocationConfirmed = !saved.refresh_token
    try {
      if (saved.refresh_token) {
        const configuration = await metadata()
        if (configuration.revocation_endpoint) {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const response = await fetchImpl(configuration.revocation_endpoint, {
                method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ token: saved.refresh_token, token_type_hint: 'refresh_token', client_id: saved.client_id }).toString()
              })
              if (response.status === 200) { revocationConfirmed = true; break }
              if (response.status < 500) break
            } catch {}
            if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 250))
          }
        }
      }
    } catch {} finally {
      try { await save(withoutTokens(state)); lastError = null } finally { signingOut = false }
    }
    return { ...publicStatus(), revocationConfirmed, ...(revocationConfirmed ? {} : { warning: '已退出本机登录，但未确认远程授权已撤销。可到 ChatGPT 设置中断开此应用。' }) }
  }
  return { getStatus, startAuthorization, handleCallback, getAccessToken, listModels, selectModel, logout }
}

module.exports = { createChatGPTAuth, ChatGPTAuthError, normalizeChatGPTAuthError: apiError }
