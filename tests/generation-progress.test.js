const test = require('node:test')
const assert = require('node:assert/strict')
const { GenerationProgress } = require('../lib/generation-progress')

test('a reconnect immediately replays the latest complete snapshot', () => {
  const progress = new GenerationProgress()
  assert.equal(progress.latest, null)
  const initial = []
  const disconnect = progress.subscribe((snapshot) => initial.push(snapshot))
  assert.deepEqual(initial, [])
  progress.publish({ stage: 'courseware', completedChunks: 1, totalChunks: 6 })
  disconnect()
  progress.publish({ stage: 'feedback', completedStudents: 3, totalStudents: 9 })
  const reconnected = []
  progress.subscribe((snapshot) => reconnected.push(snapshot))
  assert.deepEqual(reconnected, [{ stage: 'feedback', completedStudents: 3, totalStudents: 9 }])
  assert.equal('completedChunks' in progress.latest, false)
  assert.equal(initial.length, 1)
})

test('independent connections receive the same progress and unsubscribe separately', () => {
  const progress = new GenerationProgress()
  const first = []
  const second = []
  const unsubscribeFirst = progress.subscribe((snapshot) => first.push(snapshot.completedStudents))
  progress.subscribe((snapshot) => second.push(snapshot.completedStudents))
  progress.publish({ completedStudents: 3 })
  unsubscribeFirst()
  unsubscribeFirst()
  progress.publish({ completedStudents: 6 })
  assert.deepEqual(first, [3])
  assert.deepEqual(second, [3, 6])
})

test('duplicate listeners have independently owned subscriptions', () => {
  const progress = new GenerationProgress()
  let calls = 0
  const listener = () => { calls += 1 }
  const disconnectOne = progress.subscribe(listener)
  progress.subscribe(listener)
  progress.publish({ stage: 'first' })
  disconnectOne()
  progress.publish({ stage: 'second' })
  assert.equal(calls, 3)
})

test('disconnecting every consumer does not interrupt the producer or lose later progress', async () => {
  const progress = new GenerationProgress()
  const unsubscribe = progress.subscribe(() => {})
  let release
  const waiting = new Promise((resolve) => { release = resolve })
  const work = (async () => {
    progress.publish({ stage: 'generating', completedStudents: 0 })
    await waiting
    progress.publish({ stage: 'complete', completedStudents: 3 })
    return 'real provider result'
  })()
  unsubscribe()
  release()
  assert.equal(await work, 'real provider result')
  const replay = []
  progress.subscribe((snapshot) => replay.push(snapshot))
  assert.deepEqual(replay, [{ stage: 'complete', completedStudents: 3 }])
})

test('throwing and rejecting consumers cannot stop another listener or the producer', async () => {
  const progress = new GenerationProgress()
  progress.publish({ stage: 'ready' })
  assert.doesNotThrow(() => progress.subscribe(() => { throw new Error('closed response') }))
  progress.subscribe(async () => { throw new Error('rejected observer') })
  const received = []
  progress.subscribe((snapshot) => received.push(snapshot.stage))
  assert.doesNotThrow(() => progress.publish({ stage: 'complete' }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(received, ['ready', 'complete'])
})

test('producer and consumer mutation cannot change saved or delivered progress', () => {
  const progress = new GenerationProgress()
  const source = { stage: 'feedback', batch: { completed: 1 }, completedIds: ['s1'] }
  progress.subscribe((snapshot) => {
    snapshot.batch.completed = 999
    snapshot.completedIds.push('fake-student')
  })
  const received = []
  progress.subscribe((snapshot) => received.push(snapshot))
  progress.publish(source)
  source.batch.completed = 100
  source.completedIds.push('changed-after-publish')
  assert.deepEqual(received, [{ stage: 'feedback', batch: { completed: 1 }, completedIds: ['s1'] }])
  assert.equal(progress.latest, received[0])
  assert.ok(Object.isFrozen(progress.latest.batch))
})

test('close releases listeners, retains the last snapshot, and allows replay without reopening', () => {
  const progress = new GenerationProgress()
  const received = []
  progress.subscribe((snapshot) => received.push(snapshot.stage))
  const finalSnapshot = progress.publish({ stage: 'complete' })
  progress.close()
  progress.close()
  assert.equal(progress.publish({ stage: 'unexpected' }), finalSnapshot)
  const afterClose = []
  const unsubscribe = progress.subscribe((snapshot) => afterClose.push(snapshot.stage))
  unsubscribe()
  assert.deepEqual(received, ['complete'])
  assert.deepEqual(afterClose, ['complete'])
})

test('separate generation objects never share progress or listeners', () => {
  const first = new GenerationProgress()
  const second = new GenerationProgress()
  const received = []
  second.subscribe((snapshot) => received.push(snapshot))
  first.publish({ completedStudents: 3 })
  assert.equal(second.latest, null)
  assert.deepEqual(received, [])
})
