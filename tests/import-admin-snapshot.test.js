'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { importAdminSnapshot, mergeData, SOURCE_OWNER, TARGET_OWNER, ORIGIN } = require('../scripts/import-admin-snapshot')

const clone = (value) => JSON.parse(JSON.stringify(value))
const data = (classes = []) => ({ classes, oneProfiles: [], courseModules: [], scoreRecords: [], feedbackHistory: [], paperAnalyses: [], quickOptions: { homework: ['synthetic homework'] }, updatedAt: 100 })
const materialId = 'mat-synthetic-0001'

async function setup(t, { withMaterial = false, local = data() } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'personal-import-test-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const dataDir = path.join(directory, 'data')
  const backupDir = path.join(directory, 'backups')
  const snapshotPath = path.join(directory, 'source.json')
  const materialsPath = path.join(directory, 'manifest.json')
  await fs.mkdir(dataDir)
  await fs.mkdir(path.join(directory, 'chatgpt'))
  await fs.writeFile(path.join(directory, 'chatgpt', 'private-token.json'), 'must never be copied')
  const bytes = Buffer.from('synthetic textbook bytes')
  const original = data([{ id: 'class-source', name: 'Synthetic class', updatedAt: 100, students: [] }])
  const manifest = []
  if (withMaterial) {
    original.classes[0].textbook = { id: materialId, name: 'synthetic.pdf', mime: 'application/pdf', size: bytes.length, lectures: [{ key: 'lesson-a', title: 'Synthetic lesson', startPage: 2, endPage: 4 }], createdAt: 50 }
    const file = path.join(directory, 'synthetic.pdf')
    await fs.writeFile(file, bytes)
    manifest.push({ id: materialId, path: file })
  }
  await fs.writeFile(snapshotPath, JSON.stringify({ ownerId: SOURCE_OWNER, data: original }))
  await fs.writeFile(materialsPath, JSON.stringify(manifest))
  await fs.writeFile(path.join(dataDir, 'feedback-data.json'), JSON.stringify({ owners: { [TARGET_OWNER]: local } }))
  const calls = []
  const target = { ownerId: TARGET_OWNER, data: clone(local) }
  let options = { personalMode: true, changedMaterialId: false, corruptSaved: false, concurrentEdit: false, rootTimestampDrift: false, wrongStoredOwner: false }
  let targetReads = 0
  const fetchImpl = async (url, request = {}) => {
    assert.ok(url.startsWith(ORIGIN + '/api/'), 'never contacts production or an external AI')
    assert.equal(request.redirect, 'error')
    const route = url.slice(ORIGIN.length)
    const method = request.method || 'GET'
    calls.push({ route, method })
    let payload
    if (route === '/api/health') payload = { personalMode: options.personalMode, storage: { mode: 'file', dataDir } }
    else if (route === '/api/materials') {
      const form = request.body
      assert.equal(form.get('materialId'), materialId)
      assert.equal(form.get('material').name, 'synthetic.pdf')
      assert.deepEqual(JSON.parse(form.get('lectures')), original.classes[0].textbook.lectures)
      await fs.mkdir(path.join(dataDir, 'material-files'), { recursive: true })
      await fs.writeFile(path.join(dataDir, 'material-files', materialId), Buffer.from(await form.get('material').arrayBuffer()))
      await fs.writeFile(path.join(dataDir, 'materials.json'), JSON.stringify({ items: [{ id: materialId, ownerId: options.wrongStoredOwner ? 'account:other' : TARGET_OWNER }] }))
      payload = { ok: true, material: { id: options.changedMaterialId ? 'mat-wrong-0001' : materialId, name: 'synthetic.pdf', size: bytes.length, lectures: clone(original.classes[0].textbook.lectures), createdAt: 10000 } }
    } else if (route === '/api/teaching-data' && method === 'PUT') {
      target.data = JSON.parse(request.body).data
      target.data.updatedAt = 999
      if (options.corruptSaved) target.data.classes = []
      payload = { ok: true, data: clone(target.data) }
    } else if (route === '/api/teaching-data') {
      targetReads += 1
      if (options.concurrentEdit && targetReads === 2) target.data.quickOptions.homework.push('new local edit')
      if (options.rootTimestampDrift) target.data.updatedAt += 1
      payload = clone(target)
    } else throw new Error('Unexpected route')
    return { ok: true, json: async () => payload }
  }
  return { directory, dataDir, backupDir, snapshotPath, materialsPath, original, manifest, target, options, calls, bytes, run: () => importAdminSnapshot({ snapshotPath, materialsPath, backupDir, dataDir, fetchImpl }) }
}

test('imports one complete owner snapshot and exact material bytes through local APIs after a private backup', async (t) => {
  const h = await setup(t, { withMaterial: true })
  const result = await h.run()
  assert.equal(result.counts.classes, 1)
  assert.equal(result.counts.materialsUploaded, 1)
  assert.deepEqual(h.target.data.classes, h.original.classes)
  assert.deepEqual(await fs.readFile(path.join(h.dataDir, 'material-files', materialId)), h.bytes)
  const backup = JSON.parse(await fs.readFile(path.join(result.backupPath, 'target-api.json')))
  assert.equal(backup.data.classes.length, 0)
  assert.equal((await fs.stat(result.backupPath)).mode & 0o777, 0o700)
  assert.equal((await fs.stat(path.join(result.backupPath, 'target-api.json'))).mode & 0o777, 0o600)
  assert.equal((await fs.stat(path.join(result.backupPath, 'data', 'feedback-data.json'))).mode & 0o777, 0o600)
  await assert.rejects(fs.stat(path.join(result.backupPath, 'chatgpt')), { code: 'ENOENT' })
  assert.deepEqual(h.calls.map((call) => `${call.method} ${call.route}`), ['GET /api/health', 'GET /api/teaching-data', 'POST /api/materials', 'GET /api/teaching-data', 'PUT /api/teaching-data', 'GET /api/teaching-data'])
})

test('merge retains local unique records, newer matching records and local quick options by identity', () => {
  const source = data([{ id: 'same', name: 'remote', updatedAt: 100 }, { id: 'remote-only', updatedAt: 100 }])
  const target = data([{ id: 'same', name: 'newer local', updatedAt: 101 }, { id: 'local-only', updatedAt: 90 }])
  target.quickOptions.homework.push('local custom option')
  const merged = mergeData(source, target)
  assert.deepEqual(merged.classes.map((item) => item.id), ['same', 'remote-only', 'local-only'])
  assert.equal(merged.classes[0].name, 'newer local')
  assert.deepEqual(merged.quickOptions.homework, ['synthetic homework', 'local custom option'])
  assert.equal(source.classes[0].name, 'remote', 'source snapshot is immutable')
})

test('wrong source owner, missing material and size mismatch all fail before writes', async (t) => {
  const h = await setup(t, { withMaterial: true })
  await fs.writeFile(h.snapshotPath, JSON.stringify({ ownerId: 'account:someone-else', data: h.original }))
  await assert.rejects(h.run(), /指定的正式版管理员/)
  await fs.writeFile(h.snapshotPath, JSON.stringify({ ownerId: SOURCE_OWNER, data: h.original }))
  await fs.writeFile(h.materialsPath, '[]')
  await assert.rejects(h.run(), /教材清单不完整/)
  await fs.writeFile(h.materialsPath, JSON.stringify(h.manifest))
  await fs.writeFile(h.manifest[0].path, 'wrong size')
  await assert.rejects(h.run(), /大小与正式版记录不一致/)
  assert.equal(h.calls.length, 0)
})

test('nonpersonal target and wrong target owner fail without mutation', async (t) => {
  const h = await setup(t)
  h.options.personalMode = false
  await assert.rejects(h.run(), /目标不是指定/)
  h.options.personalMode = true
  h.target.ownerId = 'account:other'
  await assert.rejects(h.run(), /目标数据账户不正确/)
  assert.equal(h.calls.filter((call) => call.method !== 'GET').length, 0)
})

test('same material ID with changed bytes aborts before replacing any local file', async (t) => {
  const h = await setup(t, { withMaterial: true })
  await fs.mkdir(path.join(h.dataDir, 'material-files'))
  const existing = Buffer.from('different local textbook')
  await fs.writeFile(path.join(h.dataDir, 'material-files', materialId), existing)
  await fs.writeFile(path.join(h.dataDir, 'materials.json'), JSON.stringify({ items: [{ id: materialId, ownerId: TARGET_OWNER }] }))
  await assert.rejects(h.run(), /同编号教材内容不同/)
  assert.deepEqual(await fs.readFile(path.join(h.dataDir, 'material-files', materialId)), existing)
  assert.equal(h.calls.length, 0)
})

test('identical material belonging to the personal owner is reused without replacement', async (t) => {
  const h = await setup(t, { withMaterial: true })
  await fs.mkdir(path.join(h.dataDir, 'material-files'))
  await fs.writeFile(path.join(h.dataDir, 'material-files', materialId), h.bytes)
  await fs.writeFile(path.join(h.dataDir, 'materials.json'), JSON.stringify({ items: [{ id: materialId, ownerId: TARGET_OWNER }] }))
  const result = await h.run()
  assert.equal(result.counts.materialsReused, 1)
  assert.equal(result.counts.materialsUploaded, 0)
  assert.equal(h.calls.some((call) => call.route === '/api/materials'), false)
})

test('material ID changes stop before writing the owner snapshot', async (t) => {
  const h = await setup(t, { withMaterial: true })
  h.options.changedMaterialId = true
  await assert.rejects(h.run(), /教材接口更改了编号/)
  assert.equal(h.calls.some((call) => call.method === 'PUT'), false)
  assert.equal(h.target.data.classes.length, 0)
})

test('concurrent target edits are not overwritten and normalized response mismatches are caught', async (t) => {
  const changing = await setup(t)
  changing.options.concurrentEdit = true
  await assert.rejects(changing.run(), /导入期间发生变化/)
  assert.equal(changing.calls.some((call) => call.method === 'PUT'), false)
  const corrupting = await setup(t)
  corrupting.options.corruptSaved = true
  await assert.rejects(corrupting.run(), /保存后的数据与预期不一致/)
  assert.equal((await fs.readdir(corrupting.backupDir)).length, 1, 'backup remains available after validation failure')
})

test('backup rejects links to OAuth credentials before any mutation', async (t) => {
  const h = await setup(t)
  await fs.symlink(path.join(h.directory, 'chatgpt'), path.join(h.dataDir, 'credential-link'))
  await assert.rejects(h.run(), /符号链接/)
  assert.equal(h.calls.some((call) => call.method !== 'GET'), false)
})

test('fresh empty owner tolerates synthesized root timestamps and keeps source quick options exactly', async (t) => {
  const local = data()
  local.quickOptions = { homework: ['server default removed from source'], extraDefault: ['default'] }
  const h = await setup(t, { local })
  h.options.rootTimestampDrift = true
  await h.run()
  assert.deepEqual(h.target.data.quickOptions, h.original.quickOptions)
  const actual = { ...h.target.data }
  const expected = { ...h.original }
  delete actual.updatedAt
  delete expected.updatedAt
  assert.deepEqual(actual, expected)
})

test('material success is not reported if the persisted owner is wrong', async (t) => {
  const h = await setup(t, { withMaterial: true })
  h.options.wrongStoredOwner = true
  await assert.rejects(h.run(), /教材落盘归属校验失败/)
  assert.equal((await fs.readdir(h.backupDir)).length, 1)
})
