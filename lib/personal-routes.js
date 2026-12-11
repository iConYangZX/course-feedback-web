'use strict'

const AI_PATHS = new Set([
  '/api/generate-feedback', '/api/teaching-data/ai-polish',
  '/api/teaching-data/ai-analysis', '/api/teaching-data/paper-analysis',
  '/api/teaching-data/paper-score-recognition'
])

function installPersonalRoutes(app, { auth, origin, onConnectionChange, onModel }) {
  const host = new URL(origin).host
  app.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (req.headers.host !== host) return res.status(403).json({ error: '个人版仅允许从本机专用地址访问' })
    const source = req.headers.origin
    const crossSite = req.headers['sec-fetch-site'] === 'cross-site'
    if ((source && source !== origin) || (crossSite && req.path !== '/auth/callback')) {
      return res.status(403).json({ error: '请在个人版页面内操作' })
    }
    next()
  })

  const fail = (res, error) => res.status(error.status >= 400 && error.status < 600 ? error.status : 400)
    .json({ error: error.message || 'ChatGPT 连接失败，请重新登录', code: error.code || 'CHATGPT_ERROR' })
  app.get('/api/chatgpt/status', async (req, res) => {
    try { res.json({ ...await auth.getStatus(), usageSettingsUrl: 'https://chatgpt.com/settings/usage' }) }
    catch (error) { fail(res, error) }
  })
  app.get('/api/chatgpt/login', async (req, res) => {
    try { res.redirect(await auth.startAuthorization({ consent: req.query.consent === 'true' })) }
    catch (error) { fail(res, error) }
  })
  app.get('/auth/callback', async (req, res) => {
    try {
      await auth.handleCallback(req.query)
      onConnectionChange()
      const status = await auth.getStatus()
      if (status.planEnabled) {
        await auth.listModels()
        onModel((await auth.getStatus()).model)
      }
      res.redirect('/?chatgpt=connected')
    } catch (error) {
      res.redirect('/?chatgpt=error&message=' + encodeURIComponent(error.message || '登录未完成，请重新连接 ChatGPT'))
    }
  })
  app.get('/api/chatgpt/models', async (req, res) => {
    try {
      const models = await auth.listModels()
      const status = await auth.getStatus()
      onModel(status.model)
      res.json({ models, model: status.model })
    } catch (error) { fail(res, error) }
  })
  app.post('/api/chatgpt/model', async (req, res) => {
    try {
      await auth.selectModel(req.body && req.body.model)
      onConnectionChange()
      const status = await auth.getStatus()
      onModel(status.model)
      res.json({ ok: true, ...status })
    } catch (error) { fail(res, error) }
  })
  app.post('/api/chatgpt/logout', async (req, res) => {
    try {
      onConnectionChange()
      onModel('')
      res.json({ ok: true, ...await auth.logout() })
    } catch (error) { fail(res, error) }
  })
  // Check authorization before accepting or processing uploaded teaching files.
  app.use(async (req, res, next) => {
    if (req.method !== 'POST' || !AI_PATHS.has(req.path)) return next()
    try {
      await auth.getAccessToken()
      let status = await auth.getStatus()
      if (!status.model) {
        await auth.listModels()
        status = await auth.getStatus()
      }
      if (!status.planEnabled || !status.model) {
        throw Object.assign(new Error('请先连接支持套餐用量的 ChatGPT 账号并选择可用模型'), { status: 403 })
      }
      onModel(status.model)
      next()
    } catch (error) { fail(res, error) }
  })
}

module.exports = { installPersonalRoutes, AI_PATHS }
