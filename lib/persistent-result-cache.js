'use strict'

const fs = require('node:fs/promises')
const { constants } = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')

const VERSION = 1
const ENTRY_NAME = /^[a-f0-9]{64}\.json$/
const TEMP_NAME = /^\.[a-f0-9]{64}\.[a-f0-9-]+\.tmp$/

function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

function keyDigest(key) {
  if (typeof key !== 'string') throw new TypeError('key must be a string')
  return digest(key)
}

// Reject values JSON.stringify would silently alter or omit. Only result data
// belongs here; callers must not pass provider configuration or credentials.
function serialize(value) {
  const ancestors = new Set()
  function validate(item) {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return
    if (typeof item === 'number' && Number.isFinite(item)) return
    if (typeof item !== 'object') throw new TypeError('value must contain only serializable JSON data')
    if (ancestors.has(item)) throw new TypeError('value must not contain circular references')
    if ((Array.isArray(item) && Object.getPrototypeOf(item) !== Array.prototype) ||
        (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null)) {
      throw new TypeError('value must contain only plain JSON objects and arrays')
    }
    if (Object.getOwnPropertySymbols(item).length) throw new TypeError('value must not contain symbol keys')
    ancestors.add(item)
    if (Array.isArray(item)) {
      for (let index = 0; index < item.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(item, index)
        if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) {
          throw new TypeError('value must contain ordinary JSON array elements')
        }
        validate(descriptor.value)
      }
      if (Object.getOwnPropertyNames(item).length !== item.length + 1) throw new TypeError('value must not contain extra array properties')
    } else {
      for (const key of Object.getOwnPropertyNames(item)) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key)
        if (!Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) throw new TypeError('value must contain ordinary JSON object properties')
        validate(descriptor.value)
      }
    }
    ancestors.delete(item)
  }
  validate(value)
  return JSON.stringify(value)
}

function encode(keyHash, payload) {
  return JSON.stringify({ version: VERSION, keyHash, payload, checksum: digest(`${VERSION}:${keyHash}:${payload}`) })
}

function decode(keyHash, text) {
  const record = JSON.parse(text)
  if (!record || record.version !== VERSION || record.keyHash !== keyHash || typeof record.payload !== 'string' ||
      record.checksum !== digest(`${VERSION}:${keyHash}:${record.payload}`)) {
    throw new Error('invalid cache entry version or integrity')
  }
  const value = JSON.parse(record.payload)
  serialize(value)
  return value
}

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
}

class PersistentResultCache {
  #directory
  #maxEntries
  #maxBytes
  #onWarning
  #backend
  #initialized = false
  #entries = new Map()
  #totalBytes = 0
  #queue = Promise.resolve()
  #inFlight = new Map()

  constructor({ directory, maxEntries = 512, maxBytes = 64 * 1024 * 1024, onWarning = () => {}, backend = null } = {}) {
    if (typeof directory !== 'string' || !directory) throw new TypeError('directory must be a non-empty string')
    for (const [name, value] of Object.entries({ maxEntries, maxBytes })) {
      if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative integer`)
    }
    if (typeof onWarning !== 'function') throw new TypeError('onWarning must be a function')
    if (backend && ['get', 'set', 'delete'].some((method) => typeof backend[method] !== 'function')) throw new TypeError('invalid cache backend')
    this.#backend = backend
    this.#directory = path.resolve(directory)
    this.#maxEntries = maxEntries
    this.#maxBytes = maxBytes
    this.#onWarning = onWarning
  }

  async get(key) {
    return this.#get(keyDigest(key))
  }

  async set(key, value) {
    const keyHash = keyDigest(key)
    const payload = serialize(value)
    const task = this.#inFlight.get(keyHash)
    if (task) {
      task.invalidated = true
      this.#inFlight.delete(keyHash)
    }
    await this.#serial(() => this.#store(keyHash, payload))
    return value
  }

  async delete(key) {
    const keyHash = keyDigest(key)
    const task = this.#inFlight.get(keyHash)
    if (task) {
      task.invalidated = true
      this.#inFlight.delete(keyHash)
    }
    return this.#serial(async () => {
      if (!this.#backend) await this.#initialize()
      return this.#remove(keyHash)
    })
  }

  // Concurrent callers share the factory, but cancellation belongs to each
  // caller. Abort upstream work only when its final subscriber has left.
  getOrCreate(key, factory, { signal } = {}) {
    let keyHash
    try {
      keyHash = keyDigest(key)
      if (typeof factory !== 'function') throw new TypeError('factory must be a function')
      if (signal && (typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function' ||
          typeof signal.removeEventListener !== 'function')) throw new TypeError('signal must be an AbortSignal')
      if (signal?.aborted) return Promise.reject(abortError(signal))
    } catch (error) {
      return Promise.reject(error)
    }
    let task = this.#inFlight.get(keyHash)
    if (!task) {
      task = { controller: new AbortController(), subscribers: new Set(), invalidated: false, finished: false }
      this.#inFlight.set(keyHash, task)
      Promise.resolve().then(() => this.#create(keyHash, factory, task)).then(
        (value) => this.#finish(keyHash, task, null, value),
        (error) => this.#finish(keyHash, task, error, undefined, true)
      )
    }
    return new Promise((resolve, reject) => {
      const subscriber = { resolve, reject, signal, onAbort: null }
      subscriber.onAbort = () => {
        if (!task.subscribers.delete(subscriber)) return
        signal.removeEventListener('abort', subscriber.onAbort)
        reject(abortError(signal))
        if (!task.finished && task.subscribers.size === 0) {
          if (this.#inFlight.get(keyHash) === task) this.#inFlight.delete(keyHash)
          task.controller.abort(abortError())
        }
      }
      task.subscribers.add(subscriber)
      signal?.addEventListener('abort', subscriber.onAbort, { once: true })
      if (signal?.aborted) subscriber.onAbort()
    })
  }

  async #create(keyHash, factory, task) {
    const signal = task.controller.signal
    const cached = await this.#get(keyHash)
    if (signal.aborted) throw abortError(signal)
    if (cached !== undefined) return cached
    const value = await factory(signal)
    if (signal.aborted) throw abortError(signal)
    // Validation errors are caller errors, rather than persistence failures.
    const payload = serialize(value)
    if (!task.invalidated) {
      try {
        await this.#serial(() => this.#store(keyHash, payload, () => !signal.aborted && !task.invalidated))
      } catch (error) {
        this.#warn('write', error)
      }
    }
    if (signal.aborted) throw abortError(signal)
    return value
  }

  #finish(keyHash, task, error, value, failed = false) {
    task.finished = true
    if (this.#inFlight.get(keyHash) === task) this.#inFlight.delete(keyHash)
    for (const subscriber of task.subscribers) {
      subscriber.signal?.removeEventListener('abort', subscriber.onAbort)
      if (failed) subscriber.reject(error)
      else subscriber.resolve(value)
    }
    task.subscribers.clear()
  }

  #serial(operation) {
    const result = this.#queue.then(operation)
    this.#queue = result.catch(() => {})
    return result
  }

  #warn(operation, cause) {
    const warning = new Error(`Persistent result cache ${operation} failed`, { cause })
    warning.code = 'PERSISTENT_RESULT_CACHE_WARNING'
    try {
      Promise.resolve(this.#onWarning(warning)).catch(() => {})
    } catch { /* Diagnostics must never lose a generated result. */ }
  }

  #file(keyHash) {
    return path.join(this.#directory, `${keyHash}.json`)
  }

  #forget(keyHash) {
    const entry = this.#entries.get(keyHash)
    if (entry) this.#totalBytes -= entry.size
    this.#entries.delete(keyHash)
  }

  #remember(keyHash, size) {
    this.#forget(keyHash)
    this.#entries.set(keyHash, { size })
    this.#totalBytes += size
  }

  async #initialize() {
    if (this.#initialized) return
    await fs.mkdir(this.#directory, { recursive: true, mode: 0o700 })
    const directoryStat = await fs.lstat(this.#directory)
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error('cache directory must be a real directory')
    await fs.chmod(this.#directory, 0o700)
    const entries = []
    for (const name of await fs.readdir(this.#directory)) {
      if (TEMP_NAME.test(name)) {
        await fs.unlink(path.join(this.#directory, name)).catch((error) => { if (error.code !== 'ENOENT') throw error })
      } else if (ENTRY_NAME.test(name)) {
        const filename = path.join(this.#directory, name)
        const stat = await fs.lstat(filename).catch((error) => { if (error.code !== 'ENOENT') throw error })
        if (!stat) continue
        if (!stat.isFile() || stat.isSymbolicLink()) {
          if (stat.isSymbolicLink()) await fs.unlink(filename)
          continue
        }
        await fs.chmod(filename, 0o600)
        entries.push({ keyHash: name.slice(0, -5), size: stat.size, modified: stat.mtimeMs })
      }
    }
    this.#entries.clear()
    this.#totalBytes = 0
    entries.sort((a, b) => a.modified - b.modified)
    for (const entry of entries) this.#remember(entry.keyHash, entry.size)
    await this.#prune()
    this.#initialized = true
  }

  async #remove(keyHash) {
    if (this.#backend) return this.#backend.delete(keyHash)
    try {
      await fs.unlink(this.#file(keyHash))
      this.#forget(keyHash)
      return true
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      this.#forget(keyHash)
      return false
    }
  }

  async #prune() {
    while (this.#entries.size > this.#maxEntries || this.#totalBytes > this.#maxBytes) {
      await this.#remove(this.#entries.keys().next().value)
    }
  }

  async #get(keyHash) {
    try {
      if (this.#backend) return await this.#backend.get(keyHash)
      return await this.#serial(async () => {
        await this.#initialize()
        let handle
        let value
        let size
        try {
          handle = await fs.open(this.#file(keyHash), constants.O_RDONLY | constants.O_NOFOLLOW)
          const stat = await handle.stat()
          if (!stat.isFile() || stat.size > this.#maxBytes || this.#maxEntries === 0) throw new Error('cache entry exceeds capacity')
          size = stat.size
          value = decode(keyHash, await handle.readFile('utf8'))
        } catch (error) {
          if (error.code === 'ENOENT') this.#forget(keyHash)
          else {
            this.#warn('read', error)
            await this.#remove(keyHash)
          }
          return undefined
        } finally {
          await handle?.close()
        }
        this.#remember(keyHash, size)
        const now = new Date()
        await fs.utimes(this.#file(keyHash), now, now).catch((error) => this.#warn('touch', error))
        await this.#prune()
        return value
      })
    } catch (error) {
      this.#warn('read', error)
      return undefined
    }
  }

  async #store(keyHash, payload, isCurrent = () => true) {
    if (this.#backend) {
      if (!isCurrent()) return
      if (!this.#maxEntries || Buffer.byteLength(payload) > this.#maxBytes) return this.#backend.delete(keyHash)
      await this.#backend.set(keyHash, JSON.parse(payload), { maxEntries: this.#maxEntries, maxBytes: this.#maxBytes })
      if (!isCurrent()) await this.#backend.delete(keyHash)
      return
    }
    await this.#initialize()
    if (!isCurrent()) return
    const data = encode(keyHash, payload)
    const size = Buffer.byteLength(data)
    if (!this.#maxEntries || size > this.#maxBytes) {
      await this.#remove(keyHash)
      return
    }
    const temporary = path.join(this.#directory, `.${keyHash}.${randomUUID()}.tmp`)
    let handle
    try {
      handle = await fs.open(temporary, 'wx', 0o600)
      await handle.writeFile(data, 'utf8')
      await handle.sync()
      await handle.close()
      handle = undefined
      if (!isCurrent()) return
      await fs.rename(temporary, this.#file(keyHash))
      this.#remember(keyHash, size)
      if (!isCurrent()) await this.#remove(keyHash)
      await this.#prune()
    } finally {
      await handle?.close()
      await fs.unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error })
    }
  }
}

module.exports = { PersistentResultCache }
