const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { DatabaseHealth } = require('../lib/database-health')

const serverSource = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')
const tick = () => new Promise((resolve) => setImmediate(resolve))
function deferred() {
  let resolve
  let reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

test('database availability requires a successful read-only query and shares concurrent checks', async () => {
  const health = new DatabaseHealth()
  const work = deferred()
  const queries = []
  const pool = { query: (query) => { queries.push(query); return work.promise } }
  assert.equal(health.getStatus().connected, false)
  const first = health.check(pool)
  const second = health.check(pool)
  assert.equal(first, second)
  await tick()
  assert.deepEqual(queries, [{ text: 'SELECT 1', query_timeout: 1500 }])
  work.resolve({ rows: [{ '?column?': 1 }] })
  assert.equal((await first).connected, true)
  assert.equal(health.getStatus().connected, true)
})

test('healthy checks are cached briefly and queried again after expiry', async () => {
  let now = 0
  let calls = 0
  const health = new DatabaseHealth({ now: () => now })
  const pool = { query: async () => { calls += 1 } }
  await health.check(pool)
  await tick()
  now = 4999
  assert.equal((await health.check(pool)).connected, true)
  assert.equal(calls, 1)
  now = 5000
  await health.check(pool)
  assert.equal(calls, 2)
})

test('failed and synchronous queries return a sanitized unavailable status and can recover', async () => {
  let now = 0
  let calls = 0
  const health = new DatabaseHealth({ cacheMs: 10, now: () => now })
  const pool = { query: () => { calls += 1; throw new Error('secret database URL and password must not escape') } }
  const failed = await health.check(pool)
  assert.deepEqual(failed, { connected: false, checkedAt: 0 })
  assert.doesNotMatch(JSON.stringify(failed), /secret|password|URL/)
  await tick()
  now = 9
  await health.check(pool)
  assert.equal(calls, 1)
  now = 10
  pool.query = async () => { calls += 1 }
  assert.equal((await health.check(pool)).connected, true)
  assert.equal(calls, 2)
})

test('hung queries time out without accumulating more queued probes and eventually recover', async () => {
  let now = 0
  let calls = 0
  const health = new DatabaseHealth({ timeoutMs: 20, cacheMs: 5, now: () => now })
  const work = deferred()
  const pool = { query: () => { calls += 1; return work.promise } }
  const before = Date.now()
  assert.equal((await health.check(pool)).connected, false)
  assert.ok(Date.now() - before < 500, 'HTTP-facing health must not wait indefinitely for a connection')
  now = 100
  await Promise.all(Array.from({ length: 30 }, () => health.check(pool)))
  assert.equal(calls, 1, 'a still-pending pg checkout may own only one health query')
  work.resolve({ rows: [{ '?column?': 1 }] })
  await tick()
  assert.equal((await health.check(pool)).connected, true)
})

test('idle connection errors are handled and stale probes cannot overwrite the failure', async () => {
  const health = new DatabaseHealth({ cacheMs: 0 })
  const pool = new EventEmitter()
  const work = deferred()
  pool.query = () => work.promise
  const logs = []
  health.watchPool(pool, (...args) => logs.push(args))
  health.watchPool(pool)
  assert.equal(pool.listenerCount('error'), 1)
  const probe = health.check(pool)
  await tick()
  assert.doesNotThrow(() => pool.emit('error', new Error('private database connection details')))
  assert.equal(health.getStatus().connected, false)
  assert.deepEqual(logs, [[]], 'raw provider errors must never be passed into health log callbacks')
  work.resolve({ rows: [] })
  assert.equal((await probe).connected, false)
  await tick()
  pool.query = async () => ({ rows: [] })
  assert.equal((await health.check(pool)).connected, true)
})

test('a delayed connection timeout clears the in-flight slot so a recovered database is probed again', async () => {
  let now = 0
  let calls = 0
  const connection = deferred()
  const health = new DatabaseHealth({ timeoutMs: 20, cacheMs: 5, now: () => now })
  const pool = { query: () => { calls += 1; return connection.promise } }
  assert.equal((await health.check(pool)).connected, false)
  now = 100
  assert.equal((await health.check(pool)).connected, false)
  assert.equal(calls, 1)
  connection.reject(new Error('connection checkout timed out'))
  await tick()
  now = 110
  pool.query = async () => { calls += 1; return { rows: [{ '?column?': 1 }] } }
  assert.equal((await health.check(pool)).connected, true)
  assert.equal(calls, 2)
})

test('an error-reporting callback cannot itself crash the database error listener', () => {
  const health = new DatabaseHealth()
  const pool = new EventEmitter()
  health.watchPool(pool, () => { throw new Error('logger failed') })
  assert.doesNotThrow(() => pool.emit('error', new Error('disconnected')))
  assert.equal(health.getStatus().connected, false)
})

function healthRoute(pool, monitor, configured = true) {
  let handler
  const context = vm.createContext({
    app: { get: (route, callback) => { assert.equal(route, '/api/health'); handler = callback } },
    databasePool: pool, databaseHealth: monitor,
    DATABASE_URL: configured ? 'configured-but-not-exposed' : '',
    DATA_DIR: '/test-data', LEGACY_DATA_DIR: '/legacy-data',
    SERVER_REVISION: 'test-revision', PUBLIC_MODE: true, PERSONAL_MODE: false, proxyAgent: null,
    getAIConfig: () => ({ provider: 'custom', model: 'fixture', apiKey: 'not-returned' }),
    getAccessSession: () => null, isAccessRequired: () => true,
    getSessionDailyLimit: () => 10, getSafeSessionUser: () => null, getUsageInfoForSession: () => null
  })
  const storageStart = serverSource.indexOf('function getStorageStatus()')
  const storageEnd = serverSource.indexOf('\nfunction isAccessRequired', storageStart)
  vm.runInContext(serverSource.slice(storageStart, storageEnd), context)
  const routeStart = serverSource.indexOf("app.get('/api/health'")
  const routeEnd = serverSource.indexOf("\napp.get('/api/access/status'", routeStart)
  vm.runInContext(serverSource.slice(routeStart, routeEnd), context)
  return async () => {
    const response = { code: 200, body: null, status(code) { this.code = code; return this }, json(body) { this.body = body } }
    await handler({}, response)
    return response
  }
}

test('the real health route reports 503 on a rejected database probe and 200 after recovery', async () => {
  const monitor = new DatabaseHealth({ cacheMs: 0 })
  const pool = { query: async () => { throw new Error('postgres://private:password@secret-host') } }
  const route = healthRoute(pool, monitor)
  const failed = await route()
  assert.equal(failed.code, 503)
  assert.equal(failed.body.ok, false)
  assert.equal(failed.body.storage.databaseConfigured, true)
  assert.equal(failed.body.storage.databaseConnected, false)
  assert.doesNotMatch(JSON.stringify(failed.body), /postgres|password|secret-host|not-returned/)
  await tick()
  pool.query = async () => ({ rows: [{ '?column?': 1 }] })
  const recovered = await route()
  assert.equal(recovered.code, 200)
  assert.equal(recovered.body.ok, true)
  assert.equal(recovered.body.storage.databaseConnected, true)
  assert.equal(typeof recovered.body.storage.databaseCheckedAt, 'number')
})

test('the real health route is bounded when the pool query never settles', async () => {
  const monitor = new DatabaseHealth({ timeoutMs: 20 })
  const route = healthRoute({ query: () => new Promise(() => {}) }, monitor)
  const response = await route()
  assert.equal(response.code, 503)
  assert.equal(response.body.ok, false)
  assert.equal(response.body.storage.databaseConnected, false)
})

test('file-mode health remains healthy without claiming a database connection', async () => {
  const route = healthRoute(null, new DatabaseHealth(), false)
  const response = await route()
  assert.equal(response.code, 200)
  assert.equal(response.body.ok, true)
  assert.equal(response.body.storage.databaseConfigured, false)
  assert.equal(response.body.storage.databaseConnected, false)
  assert.equal(response.body.storage.databaseCheckedAt, null)
})

test('the actual pool factory registers its idle error listener before returning the pool', () => {
  class FakePool extends EventEmitter { constructor(options) { super(); this.options = options } }
  const logs = []
  const monitor = new DatabaseHealth()
  const context = vm.createContext({
    require: (name) => { assert.equal(name, 'pg'); return { Pool: FakePool } },
    DATABASE_URL: 'fixture-connection-string', databaseHealth: monitor,
    console: { error: (...args) => logs.push(args) }
  })
  const start = serverSource.indexOf('function createDatabasePool()')
  const end = serverSource.indexOf('\nasync function ensureDatabaseSchema', start)
  vm.runInContext(serverSource.slice(start, end), context)
  const pool = context.createDatabasePool()
  assert.equal(pool.options.connectionTimeoutMillis, 5000)
  assert.equal(pool.listenerCount('error'), 1)
  assert.doesNotThrow(() => pool.emit('error', new Error('private-password-error')))
  assert.equal(monitor.getStatus().connected, false)
  assert.equal(logs.length, 1)
  assert.doesNotMatch(JSON.stringify(logs), /private-password-error|fixture-connection-string/)
})
