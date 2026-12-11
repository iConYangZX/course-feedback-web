#!/usr/bin/env node
'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')

const ORIGIN = 'http://127.0.0.1:5188'
const SOURCE_OWNER = 'account:admin-iconyang'
const TARGET_OWNER = 'account:personal-local'
const DATA_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Course Feedback Personal', 'data')
const COLLECTIONS = ['classes', 'oneProfiles', 'courseModules', 'scoreRecords', 'feedbackHistory', 'paperAnalyses']
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')

function failure(message) { throw new Error(message) }
function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function withoutRootTimestamp(data) {
  const copy = { ...data }
  delete copy.updatedAt
  return copy
}

function validateData(data) {
  if (!isObject(data) || !isObject(data.quickOptions)) failure('数据快照结构不完整，尚未导入。')
  for (const key of COLLECTIONS) {
    if (!Array.isArray(data[key])) failure('数据快照缺少必要集合，尚未导入。')
    const ids = new Set()
    for (const item of data[key]) {
      if (!isObject(item) || typeof item.id !== 'string' || !item.id || ids.has(item.id)) failure('数据包含缺失或重复编号，尚未导入。')
      ids.add(item.id)
    }
  }
}

function mergeData(source, target) {
  validateData(source)
  validateData(target)
  const merged = { ...target, ...source }
  for (const key of COLLECTIONS) {
    const current = new Map(target[key].map((item) => [item.id, item]))
    const incomingIds = new Set(source[key].map((item) => item.id))
    merged[key] = source[key].map((item) => {
      const local = current.get(item.id)
      return local && Number(local.updatedAt || 0) > Number(item.updatedAt || 0) ? local : item
    }).concat(target[key].filter((item) => !incomingIds.has(item.id)))
  }
  merged.quickOptions = {}
  const targetEmpty = COLLECTIONS.every((key) => target[key].length === 0)
  for (const key of new Set([...Object.keys(source.quickOptions), ...Object.keys(target.quickOptions)])) {
    const incoming = source.quickOptions[key] || []
    const local = target.quickOptions[key] || []
    if (!Array.isArray(incoming) || !Array.isArray(local)) failure('快捷选项格式不正确，尚未导入。')
    if (targetEmpty && !(key in source.quickOptions)) continue
    merged.quickOptions[key] = targetEmpty ? [...incoming] : [...new Set([...incoming, ...local])]
    if (merged.quickOptions[key].length > 60) failure('合并后的快捷选项超过当前服务容量，尚未导入。')
  }
  if (merged.paperAnalyses.length > 80) failure('合并后的试卷历史超过当前服务容量，尚未导入。')
  merged.updatedAt = Math.max(Number(source.updatedAt || 0), Number(target.updatedAt || 0))
  return merged
}

async function readJson(file, message) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) } catch { failure(message) }
}

async function optionalJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) }
  catch (error) {
    if (error.code === 'ENOENT') return fallback
    failure('本地数据索引无法读取，尚未导入。')
  }
}

async function optionalBytes(file) {
  try {
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink()) failure('本地教材不是普通文件，尚未导入。')
    return await fs.readFile(file)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function copyPrivateTree(source, destination) {
  await fs.mkdir(destination, { recursive: true, mode: 0o700 })
  await fs.chmod(destination, 0o700)
  let entries
  try { entries = await fs.readdir(source, { withFileTypes: true }) }
  catch (error) { if (error.code === 'ENOENT') return; throw error }
  for (const entry of entries) {
    const from = path.join(source, entry.name)
    const to = path.join(destination, entry.name)
    if (entry.isSymbolicLink()) failure('本地数据目录包含符号链接，已停止备份和导入。')
    if (entry.isDirectory()) await copyPrivateTree(from, to)
    else if (entry.isFile()) {
      await fs.copyFile(from, to)
      await fs.chmod(to, 0o600)
    } else failure('本地数据目录包含非普通文件，已停止备份和导入。')
  }
}

async function backupTarget(backupDir, dataDir, target) {
  const base = path.resolve(backupDir)
  const source = path.resolve(dataDir)
  if (base === source || base.startsWith(source + path.sep)) failure('备份目录不能放在正在备份的数据目录内。')
  try {
    const stat = await fs.lstat(source)
    if (!stat.isDirectory() || stat.isSymbolicLink()) failure('个人版数据目录不安全，已停止导入。')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  await fs.mkdir(base, { recursive: true, mode: 0o700 })
  const baseStat = await fs.lstat(base)
  if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) failure('备份目标必须是本地普通目录。')
  await fs.chmod(base, 0o700)
  const directory = await fs.mkdtemp(path.join(base, 'before-import-'))
  await fs.chmod(directory, 0o700)
  await fs.writeFile(path.join(directory, 'target-api.json'), JSON.stringify(target, null, 2), { mode: 0o600, flag: 'wx' })
  // Only data/ is copied. Its sibling chatgpt/ contains OAuth credentials and is never read.
  await copyPrivateTree(source, path.join(directory, 'data'))
  return directory
}

async function prepareMaterials(sourceData, manifest, dataDir) {
  if (!Array.isArray(manifest)) failure('教材清单必须是数组，尚未导入。')
  const refs = new Map()
  for (const item of sourceData.classes) {
    const material = item.textbook
    if (!material || !material.id) continue
    if (!/^mat-[a-z0-9-]{8,}$/i.test(material.id)) failure('教材编号格式无法安全保留，尚未导入。')
    if (!refs.has(material.id)) refs.set(material.id, [])
    refs.get(material.id).push(material)
  }
  const paths = new Map()
  for (const item of manifest) {
    if (!isObject(item) || !refs.has(item.id) || paths.has(item.id) || typeof item.path !== 'string' || !path.isAbsolute(item.path)) failure('教材清单包含无效、重复或不相关条目，尚未导入。')
    paths.set(item.id, item.path)
  }
  if (paths.size !== refs.size) failure('教材清单不完整，尚未导入。')
  const index = await optionalJson(path.join(dataDir, 'materials.json'), { items: [] })
  if (!Array.isArray(index.items)) failure('本地教材索引格式不正确，尚未导入。')
  const plans = []
  for (const [id, references] of refs) {
    let bytes
    try {
      const stat = await fs.stat(paths.get(id))
      if (!stat.isFile()) failure('教材来源不是普通文件，尚未导入。')
      bytes = await fs.readFile(paths.get(id))
    } catch { failure('教材文件无法读取，尚未导入。') }
    if (!bytes.length || bytes.length > 20 * 1024 * 1024 || references.some((item) => Number(item.size) !== bytes.length)) failure('教材文件大小与正式版记录不一致，尚未导入。')
    const metadata = references[0]
    const name = metadata.name || metadata.originalName
    if (typeof name !== 'string' || !/\.(pdf|docx|pptx|txt|md|png|jpg|jpeg|webp)$/i.test(name)) failure('教材文件名或类型不受支持，尚未导入。')
    const matches = index.items.filter((item) => item.id === id)
    if (matches.length > 1 || matches.some((item) => item.ownerId !== TARGET_OWNER)) failure('教材编号存在其他归属，尚未导入。')
    const existing = await optionalBytes(path.join(dataDir, 'material-files', id))
    const hash = digest(bytes)
    if (existing && digest(existing) !== hash) failure('同编号教材内容不同；为保护已有教材，尚未导入。')
    plans.push({ id, name, mime: metadata.mime || 'application/octet-stream', lectures: metadata.lectures || [], bytes, hash, skip: Boolean(existing && matches.length) })
  }
  return plans
}

async function importAdminSnapshot({ snapshotPath, materialsPath, backupDir, dataDir = DATA_DIR, fetchImpl = globalThis.fetch }) {
  if (!snapshotPath || !materialsPath || !backupDir) failure('必须指定快照、教材清单和备份目录。')
  const snapshot = await readJson(snapshotPath, '无法读取正式版快照。')
  if (snapshot.ownerId !== SOURCE_OWNER) failure('快照并非指定的正式版管理员，尚未导入。')
  validateData(snapshot.data)
  const manifest = await readJson(materialsPath, '无法读取教材清单。')
  const plans = await prepareMaterials(snapshot.data, manifest, dataDir)
  async function request(route, options = {}) {
    let response, data
    try {
      response = await fetchImpl(ORIGIN + route, { ...options, redirect: 'error' })
      data = await response.json()
    } catch { failure('本地个人版接口无法读取，导入已停止；已有备份保留。') }
    if (!response.ok || !isObject(data) || data.error) failure('本地个人版接口拒绝操作，导入已停止；已有备份保留。')
    return data
  }
  const health = await request('/api/health')
  if (health.personalMode !== true || health.storage?.mode !== 'file' || path.resolve(health.storage?.dataDir || '') !== path.resolve(dataDir)) failure('目标不是指定的本地个人版文件存储，尚未导入。')
  const target = await request('/api/teaching-data')
  if (target.ownerId !== TARGET_OWNER) failure('目标数据账户不正确，尚未导入。')
  const merged = mergeData(snapshot.data, target.data)
  const body = JSON.stringify({ data: merged })
  if (Buffer.byteLength(body) >= 1024 * 1024) failure('完整快照超过当前接口容量，尚未导入。')
  const backupPath = await backupTarget(backupDir, dataDir, target)
  let uploaded = 0
  for (const material of plans) {
    if (material.skip) continue
    const form = new FormData()
    form.append('material', new Blob([material.bytes], { type: material.mime }), material.name)
    form.append('materialId', material.id)
    form.append('lectures', JSON.stringify(material.lectures))
    const result = await request('/api/materials', { method: 'POST', body: form })
    if (result.material?.id !== material.id) failure('教材接口更改了编号，已停止档案导入；请从备份核对。')
    if (result.material.name !== material.name || Number(result.material.size) !== material.bytes.length || !isDeepStrictEqual(result.material.lectures, material.lectures)) failure('教材接口返回的元数据不一致，已停止档案导入；请从备份核对。')
    uploaded += 1
  }
  const beforeWrite = await request('/api/teaching-data')
  if (beforeWrite.ownerId !== TARGET_OWNER || !isDeepStrictEqual(withoutRootTimestamp(beforeWrite.data || {}), withoutRootTimestamp(target.data))) failure('个人版数据在导入期间发生变化，已停止覆盖；备份和已上传教材保留。')
  const saved = await request('/api/teaching-data', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body })
  if (!isDeepStrictEqual(withoutRootTimestamp(saved.data || {}), withoutRootTimestamp(merged))) failure('保存后的数据与预期不一致，请保留备份并检查。')
  const verified = await request('/api/teaching-data')
  if (verified.ownerId !== TARGET_OWNER || !isDeepStrictEqual(withoutRootTimestamp(verified.data || {}), withoutRootTimestamp(merged))) failure('回读核验不一致，请保留备份并检查。')
  const storedIndex = await optionalJson(path.join(dataDir, 'materials.json'), { items: [] })
  if (!Array.isArray(storedIndex.items)) failure('教材索引回读失败，请保留备份并检查。')
  for (const material of plans) {
    const owners = storedIndex.items.filter((item) => item.id === material.id)
    if (owners.length !== 1 || owners[0].ownerId !== TARGET_OWNER) failure('教材落盘归属校验失败，请保留备份并检查。')
    const stored = await optionalBytes(path.join(dataDir, 'material-files', material.id))
    if (!stored || digest(stored) !== material.hash) failure('教材落盘校验失败，请保留备份并检查。')
  }
  return { backupPath, counts: { ...Object.fromEntries(COLLECTIONS.map((key) => [key, merged[key].length])), materials: plans.length, materialsUploaded: uploaded, materialsReused: plans.length - uploaded, backupsCreated: 1 } }
}

function parseArgs(args) {
  const result = {}
  const names = { '--snapshot': 'snapshotPath', '--materials': 'materialsPath', '--backup-dir': 'backupDir' }
  for (let index = 0; index < args.length; index += 2) {
    const name = names[args[index]]
    if (!name || !args[index + 1] || result[name]) failure('参数格式：--snapshot 文件 --materials 清单 --backup-dir 目录')
    result[name] = args[index + 1]
  }
  return result
}

if (require.main === module) {
  Promise.resolve().then(() => importAdminSnapshot(parseArgs(process.argv.slice(2))))
    .then((result) => console.log(JSON.stringify(result.counts)))
    .catch((error) => { console.error(error.message); process.exitCode = 1 })
}

module.exports = { importAdminSnapshot, mergeData, SOURCE_OWNER, TARGET_OWNER, ORIGIN }
