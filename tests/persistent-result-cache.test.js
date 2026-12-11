const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { PersistentResultCache } = require('../lib/persistent-result-cache')

function deferred() {
  let resolve
  let reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'persistent-result-cache-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const directory = path.join(root, 'cache')
  return { root, directory, cache: new PersistentResultCache({ directory, ...options }) }
}

function entryPath(directory, key) {
  return path.join(directory, `${createHash('sha256').update(key).digest('hex')}.json`)
}

async function diskUsage(directory) {
  const names = await fs.readdir(directory)
  const files = await Promise.all(names.map(async (name) => ({ name, size: (await fs.stat(path.join(directory, name))).size })))
  return { files, size: files.reduce((sum, file) => sum + file.size, 0) }
}

test('JSON and string results survive a new cache instance without a factory call or TTL', async (t) => {
  const { cache, directory } = await fixture(t)
  const result = { students: [{ id: 'synthetic', feedback: '课堂表现良好' }], complete: true, count: 1, absent: null }
  assert.equal(await cache.set('feedback', result), result)
  await cache.set('summary', '课件摘要')
  const old = new Date('2000-01-01T00:00:00Z')
  await fs.utimes(entryPath(directory, 'feedback'), old, old)
  const restarted = new PersistentResultCache({ directory })
  assert.deepEqual(await restarted.getOrCreate('feedback', () => { throw new Error('must reuse disk result') }), result)
  assert.equal(await restarted.get('summary'), '课件摘要')
  assert.equal(await restarted.get('missing'), undefined)
  assert.equal((await fs.stat(directory)).mode & 0o777, 0o700)
  for (const { name } of (await diskUsage(directory)).files) {
    assert.match(name, /^[a-f0-9]{64}\.json$/)
    assert.equal((await fs.stat(path.join(directory, name))).mode & 0o777, 0o600)
  }
})

test('simultaneous misses share one factory and different keys can generate in parallel', async (t) => {
  const { cache } = await fixture(t)
  const firstStarted = deferred()
  const secondStarted = deferred()
  const complete = deferred()
  let calls = 0
  const one = cache.getOrCreate('a', async (signal) => {
    calls += 1
    assert.ok(signal instanceof AbortSignal)
    firstStarted.resolve()
    return complete.promise
  })
  const shared = cache.getOrCreate('a', () => { throw new Error('duplicate factory') })
  const independent = cache.getOrCreate('b', async () => { secondStarted.resolve(); return complete.promise })
  await Promise.all([firstStarted.promise, secondStarted.promise])
  assert.equal(calls, 1)
  complete.resolve({ summary: '完成' })
  assert.deepEqual(await Promise.all([one, shared, independent]), Array(3).fill({ summary: '完成' }))
})

test('failed and invalid factories are not cached and can be retried', async (t) => {
  const { cache } = await fixture(t)
  const failed = deferred()
  const started = deferred()
  const first = cache.getOrCreate('retry', () => { started.resolve(); return failed.promise })
  const second = cache.getOrCreate('retry', () => 'duplicate')
  const settled = Promise.allSettled([first, second])
  await started.promise
  failed.reject(new Error('synthetic failure'))
  const results = await settled
  assert.ok(results.every((result) => result.status === 'rejected' && /synthetic failure/.test(result.reason.message)))
  assert.equal(await cache.get('retry'), undefined)
  assert.equal(await cache.getOrCreate('retry', () => 'success'), 'success')
  const falsyFailure = await Promise.allSettled([cache.getOrCreate('falsy-failure', () => { throw null })])
  assert.equal(falsyFailure[0].status, 'rejected')
  assert.equal(falsyFailure[0].reason, null)
  for (const value of [undefined, NaN, Infinity, 1n, () => {}, Symbol('bad'), { nested: undefined }, [undefined], new Date()]) {
    await assert.rejects(cache.getOrCreate('invalid', () => value), TypeError)
    assert.equal(await cache.get('invalid'), undefined)
  }
  const circular = {}
  circular.self = circular
  await assert.rejects(cache.set('invalid', circular), /circular/)
  assert.equal(await cache.getOrCreate('invalid', () => null), null)
  assert.equal(await cache.getOrCreate('invalid', () => 'unexpected'), null)
})

test('malformed, modified, wrong-version, and swapped entries are cache misses', async (t) => {
  const warnings = []
  const { cache, directory } = await fixture(t, { onWarning: (warning) => warnings.push(warning) })
  await cache.set('broken', 'original')
  await fs.writeFile(entryPath(directory, 'broken'), '{truncated')
  assert.equal(await cache.get('broken'), undefined)
  await assert.rejects(fs.access(entryPath(directory, 'broken')), { code: 'ENOENT' })
  for (const edit of [
    (record) => { record.payload = JSON.stringify('tampered') },
    (record) => { record.version += 1 },
    (record) => { record.keyHash = '0'.repeat(64) }
  ]) {
    await cache.set('modified', 'original')
    const record = JSON.parse(await fs.readFile(entryPath(directory, 'modified'), 'utf8'))
    edit(record)
    await fs.writeFile(entryPath(directory, 'modified'), JSON.stringify(record))
    assert.equal(await cache.get('modified'), undefined)
  }
  await cache.set('source', 'user one')
  await fs.copyFile(entryPath(directory, 'source'), entryPath(directory, 'target'))
  assert.equal(await cache.get('target'), undefined)
  assert.equal(await cache.get('source'), 'user one')
  assert.equal(warnings.length, 5)
})

test('arbitrary keys are hashed, isolated, and never written in plaintext', async (t) => {
  const { cache, directory, root } = await fixture(t)
  const keys = ['', '../escape', '/absolute/location', 'user-a|model-a|synthetic-secret-marker', 'user-b|model-a|synthetic-secret-marker', '用户\u0000课程']
  for (const [index, key] of keys.entries()) await cache.set(key, `value-${index}`)
  for (const [index, key] of keys.entries()) assert.equal(await cache.get(key), `value-${index}`)
  const filenames = await fs.readdir(directory)
  assert.equal(filenames.length, keys.length)
  for (const name of filenames) {
    assert.match(name, /^[a-f0-9]{64}\.json$/)
    assert.doesNotMatch(await fs.readFile(path.join(directory, name), 'utf8'), /synthetic-secret-marker/)
  }
  assert.deepEqual(await fs.readdir(root), ['cache'])
})

test('entry limits evict the least recently used result and still apply after restart', async (t) => {
  const { cache, directory } = await fixture(t, { maxEntries: 2 })
  await cache.set('a', 'A')
  await cache.set('b', 'B')
  await cache.get('a')
  await cache.set('c', 'C')
  assert.equal(await cache.get('a'), 'A')
  assert.equal(await cache.get('b'), undefined)
  assert.equal(await cache.get('c'), 'C')
  assert.equal((await diskUsage(directory)).files.length, 2)
  await fs.utimes(entryPath(directory, 'a'), new Date(1000), new Date(1000))
  await fs.utimes(entryPath(directory, 'c'), new Date(2000), new Date(2000))
  const restarted = new PersistentResultCache({ directory, maxEntries: 1 })
  assert.equal(await restarted.get('a'), undefined)
  assert.equal(await restarted.get('c'), 'C')
  assert.equal((await diskUsage(directory)).files.length, 1)
})

test('byte limits count disk bytes and oversized results are returned without being saved', async (t) => {
  const { cache, directory } = await fixture(t, { maxBytes: 650 })
  await cache.set('a', '甲'.repeat(30))
  await cache.set('b', '乙'.repeat(30))
  await cache.set('c', '丙'.repeat(30))
  assert.ok((await diskUsage(directory)).size <= 650)
  assert.equal(await cache.get('a'), undefined)
  assert.equal(await cache.get('c'), '丙'.repeat(30))
  const large = '超'.repeat(1000)
  assert.equal(await cache.getOrCreate('large', () => large), large)
  assert.equal(await cache.get('large'), undefined)
  assert.ok((await diskUsage(directory)).size <= 650)
  const smaller = new PersistentResultCache({ directory, maxBytes: 1 })
  assert.equal(await smaller.get('c'), undefined)
  assert.equal((await diskUsage(directory)).size, 0)
})

test('zero capacity disables persistent caching while still sharing in-flight work', async (t) => {
  const { cache, directory } = await fixture(t, { maxEntries: 0 })
  const complete = deferred()
  const one = cache.getOrCreate('disabled', () => complete.promise)
  const two = cache.getOrCreate('disabled', () => { throw new Error('duplicate') })
  complete.resolve('generated')
  assert.deepEqual(await Promise.all([one, two]), ['generated', 'generated'])
  assert.equal(await cache.get('disabled'), undefined)
  assert.deepEqual(await fs.readdir(directory), [])
})

test('a persistence failure or warning callback failure does not discard a generated result', async (t) => {
  const { root } = await fixture(t)
  const directory = path.join(root, 'not-a-directory')
  await fs.writeFile(directory, 'block cache creation')
  const warnings = []
  const cache = new PersistentResultCache({ directory, onWarning: (warning) => { warnings.push(warning); throw new Error('logger failed') } })
  const result = { feedback: 'successful generation' }
  assert.equal(await cache.getOrCreate('a', () => result), result)
  assert.ok(warnings.some((warning) => /write failed/.test(warning.message)))
  assert.equal(await cache.get('a'), undefined)
  await assert.rejects(cache.set('b', 'direct write reports failures'))
  const asyncWarningCache = new PersistentResultCache({ directory, onWarning: async () => { throw new Error('async logger failed') } })
  assert.equal(await asyncWarningCache.getOrCreate('a', () => 'still returned'), 'still returned')
  await fs.unlink(directory)
  assert.equal(await cache.getOrCreate('a', () => 'recovered'), 'recovered')
  assert.equal(await new PersistentResultCache({ directory }).get('a'), 'recovered')
})

test('startup removes interrupted temporary writes and leaves unrelated files alone', async (t) => {
  const { directory } = await fixture(t)
  await fs.mkdir(directory)
  const temporaryName = `.${'a'.repeat(64)}.1234-5678.tmp`
  await fs.writeFile(path.join(directory, temporaryName), 'interrupted write')
  await fs.writeFile(path.join(directory, 'keep.txt'), 'unrelated')
  const restarted = new PersistentResultCache({ directory })
  assert.equal(await restarted.get('anything'), undefined)
  assert.deepEqual(await fs.readdir(directory), ['keep.txt'])
  await restarted.set('valid', 'saved')
  assert.ok((await fs.readdir(directory)).every((name) => !name.endsWith('.tmp')))
})

test('deleting a key removes it on disk and prevents older work from refilling it', async (t) => {
  const { cache, directory } = await fixture(t)
  await cache.set('saved', 'original')
  assert.equal(await cache.delete('saved'), true)
  assert.equal(await cache.delete('saved'), false)
  assert.equal(await new PersistentResultCache({ directory }).get('saved'), undefined)
  const started = deferred()
  const complete = deferred()
  const old = cache.getOrCreate('pending', () => { started.resolve(); return complete.promise })
  await started.promise
  await cache.delete('pending')
  await cache.set('pending', 'newer result')
  complete.resolve('old result')
  assert.equal(await old, 'old result')
  assert.equal(await cache.get('pending'), 'newer result')
})

test('cancelling one caller leaves other callers and their shared factory active', async (t) => {
  const { cache } = await fixture(t)
  const cancelled = new AbortController()
  const started = deferred()
  const complete = deferred()
  let sharedSignal
  const first = cache.getOrCreate('shared', (signal) => { sharedSignal = signal; started.resolve(); return complete.promise }, { signal: cancelled.signal })
  const rejection = assert.rejects(first, { name: 'AbortError' })
  const second = cache.getOrCreate('shared', () => { throw new Error('duplicate') })
  await started.promise
  cancelled.abort()
  await rejection
  assert.equal(sharedSignal.aborted, false)
  complete.resolve('retained')
  assert.equal(await second, 'retained')
  assert.equal(await cache.get('shared'), 'retained')
})

test('cancelling every caller aborts upstream and ignored late results cannot replace a retry', async (t) => {
  const { cache } = await fixture(t)
  const controllers = [new AbortController(), new AbortController()]
  const started = deferred()
  const complete = deferred()
  const oldFactoryFinished = deferred()
  let sharedSignal
  const one = cache.getOrCreate('cancelled', async (signal) => {
    sharedSignal = signal
    started.resolve()
    const value = await complete.promise
    oldFactoryFinished.resolve()
    return value
  }, { signal: controllers[0].signal })
  const two = cache.getOrCreate('cancelled', () => { throw new Error('duplicate') }, { signal: controllers[1].signal })
  const rejections = Promise.all([assert.rejects(one, { name: 'AbortError' }), assert.rejects(two, { name: 'AbortError' })])
  await started.promise
  controllers[0].abort()
  assert.equal(sharedSignal.aborted, false)
  controllers[1].abort()
  await rejections
  assert.equal(sharedSignal.aborted, true)
  assert.equal(await cache.getOrCreate('cancelled', () => 'fresh retry'), 'fresh retry')
  complete.resolve('ignored old result')
  await oldFactoryFinished.promise
  assert.equal(await cache.get('cancelled'), 'fresh retry')
})

test('a signal aborted before subscribing does not read or invoke a factory', async (t) => {
  const { cache, directory } = await fixture(t)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(cache.getOrCreate('a', () => { throw new Error('must not run') }, { signal: controller.signal }), { name: 'AbortError' })
  await assert.rejects(fs.access(directory), { code: 'ENOENT' })
})

test('cache files cannot follow a symlink to external result contents', async (t) => {
  const { cache, directory, root } = await fixture(t)
  const external = path.join(root, 'external.json')
  await fs.writeFile(external, 'external contents', { mode: 0o644 })
  await fs.mkdir(directory)
  await fs.symlink(external, entryPath(directory, 'linked'))
  assert.equal(await cache.get('linked'), undefined)
  assert.equal(await fs.readFile(external, 'utf8'), 'external contents')
  assert.equal((await fs.stat(external)).mode & 0o777, 0o644)
})

test('invalid options and keys fail explicitly', async (t) => {
  const { cache, directory } = await fixture(t)
  assert.throws(() => new PersistentResultCache(), /directory/)
  assert.throws(() => new PersistentResultCache({ directory, maxEntries: -1 }), /non-negative/)
  assert.throws(() => new PersistentResultCache({ directory, maxBytes: Infinity }), /non-negative/)
  assert.throws(() => new PersistentResultCache({ directory, onWarning: true }), /function/)
  await assert.rejects(cache.get(null), /key/)
  await assert.rejects(cache.set({}, 'value'), /key/)
  await assert.rejects(cache.getOrCreate('key', null), /factory/)
  await assert.rejects(cache.getOrCreate('key', () => 'value', { signal: {} }), /AbortSignal/)
})
