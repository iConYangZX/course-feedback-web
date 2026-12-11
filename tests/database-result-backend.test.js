'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { PersistentResultCache } = require('../lib/persistent-result-cache')
const { createDatabaseResultBackend } = require('../lib/database-result-backend')

function database() {
  const rows = new Map()
  const calls = []
  let clock = 0
  const pool = { async query({ text, values }) {
    calls.push({ text, values })
    const [namespace, key] = values
    const id = `${namespace}:${key}`
    if (text.startsWith('select value')) return { rows: rows.has(id) ? [{ value: structuredClone(rows.get(id).value) }] : [] }
    if (text.startsWith('insert into')) {
      rows.set(id, { namespace, key, value: JSON.parse(values[2]), size: values[3], clock: ++clock })
      return { rowCount: 1 }
    }
    if (text.includes('ranked where')) {
      let size = 0
      const ordered = [...rows.values()].filter(row => row.namespace === namespace).sort((a, b) => b.clock - a.clock)
      ordered.forEach((row, index) => {
        size += row.size
        if (index + 1 > values[1] || size > values[2]) rows.delete(`${namespace}:${row.key}`)
      })
      return { rowCount: 0 }
    }
    return { rowCount: Number(rows.delete(id)) }
  } }
  return { pool, rows, calls }
}

function cache(db, namespace = 'feedback', options = {}) {
  return new PersistentResultCache({ directory: '/unused-database-cache',
    backend: createDatabaseResultBackend(() => db.pool, namespace), ...options })
}

test('cloud caches survive a fresh server instance and keep namespaces and owners separate', async () => {
  const db = database()
  await cache(db).set('account:A:same-input', { student: 'synthetic A', feedback: '已完成' })
  const restarted = cache(db)
  assert.deepEqual(await restarted.get('account:A:same-input'), { student: 'synthetic A', feedback: '已完成' })
  assert.equal(await restarted.get('account:B:same-input'), undefined)
  assert.equal(await cache(db, 'courseware').get('account:A:same-input'), undefined)
  assert.ok(db.calls.every(call => !JSON.stringify(call.values).includes('account:A')))
  await restarted.delete('account:A:same-input')
  assert.equal(await cache(db).get('account:A:same-input'), undefined)
})

test('cloud cache shares same-key generation and supports independent cancellation', async () => {
  const db = database()
  const store = cache(db)
  let release
  let generated = 0
  const pending = new Promise(resolve => { release = resolve })
  const controller = new AbortController()
  const factory = async () => { generated++; await pending; return 'shared chapter facts' }
  const first = store.getOrCreate('owner:chapter', factory, { signal: controller.signal })
  const second = store.getOrCreate('owner:chapter', factory)
  controller.abort()
  await assert.rejects(first, { name: 'AbortError' })
  release()
  assert.equal(await second, 'shared chapter facts')
  assert.equal(generated, 1)
  assert.equal(await cache(db).get('owner:chapter'), 'shared chapter facts')
})

test('cloud cache bounds storage and never stores oversized values', async () => {
  const db = database()
  const store = cache(db, 'feedback', { maxEntries: 2, maxBytes: 20 })
  await store.set('a', 'first')
  await store.set('b', 'second')
  await store.set('c', 'third')
  assert.equal(await store.get('a'), undefined)
  assert.equal(await store.get('b'), 'second')
  await store.set('c', 'x'.repeat(50))
  assert.equal(await store.get('c'), undefined)
})

test('database failure preserves completed generated output without caching a false success', async () => {
  const warnings = []
  const db = { pool: { query: async () => { throw new Error('private connection failure') } } }
  const store = cache(db, 'feedback', { onWarning: warning => warnings.push(warning.code) })
  assert.equal(await store.getOrCreate('owner:key', async () => 'completed output'), 'completed output')
  assert.ok(warnings.length >= 2)
  assert.equal(await store.get('owner:key'), undefined)
})

test('abandoning every subscriber prevents storing a late cloud result', async () => {
  const db = database()
  const store = cache(db)
  const controller = new AbortController()
  let release
  let entered
  const running = new Promise(resolve => { entered = resolve })
  const pending = new Promise(resolve => { release = resolve })
  const request = store.getOrCreate('owner:cancelled', async () => { entered(); await pending; return 'late' }, { signal: controller.signal })
  await running
  controller.abort()
  await assert.rejects(request, { name: 'AbortError' })
  release()
  await new Promise(setImmediate)
  assert.equal(await cache(db).get('owner:cancelled'), undefined)
})

test('cancellation during a database write removes the late result', async () => {
  const db = database()
  const original = db.pool.query
  let release
  let entered
  const writing = new Promise(resolve => { entered = resolve })
  const pending = new Promise(resolve => { release = resolve })
  db.pool.query = async query => {
    if (query.text.startsWith('insert into')) { entered(); await pending }
    return original(query)
  }
  const store = cache(db)
  const controller = new AbortController()
  const work = store.getOrCreate('owner:late-write', async () => 'late result', { signal: controller.signal })
  await writing
  controller.abort()
  await assert.rejects(work, { name: 'AbortError' })
  release()
  await new Promise(setImmediate)
  assert.equal(await cache(db).get('owner:late-write'), undefined)
})
