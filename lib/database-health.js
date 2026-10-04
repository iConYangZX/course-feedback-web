'use strict'

class DatabaseHealth {
  #timeoutMs
  #cacheMs
  #now
  #latest = Object.freeze({ connected: false, checkedAt: null })
  #pending = null
  #epoch = 0
  #watchedPools = new WeakSet()

  constructor({ timeoutMs = 1500, cacheMs = 5000, now = Date.now } = {}) {
    this.#timeoutMs = timeoutMs
    this.#cacheMs = cacheMs
    this.#now = now
  }

  getStatus() {
    return this.#latest
  }

  markDisconnected() {
    this.#epoch += 1
    this.#record(false)
  }

  watchPool(pool, reportError = () => {}) {
    if (this.#watchedPools.has(pool)) return pool
    this.#watchedPools.add(pool)
    pool.on('error', () => {
      this.markDisconnected()
      // Neither the health payload nor a log callback receives database URLs,
      // query text, credentials or the provider's original error message.
      try { reportError() } catch {}
    })
    return pool
  }

  check(pool) {
    if (!pool) return Promise.resolve({ connected: false, checkedAt: null })
    if (this.#latest.checkedAt !== null && this.#now() - this.#latest.checkedAt < this.#cacheMs) {
      return Promise.resolve(this.#latest)
    }
    if (this.#pending) return this.#pending.promise

    let resolve
    const request = {
      epoch: this.#epoch,
      promise: new Promise((done) => { resolve = done })
    }
    this.#pending = request
    const timer = setTimeout(() => {
      if (this.#epoch === request.epoch) this.#record(false)
      resolve(this.#latest)
    }, this.#timeoutMs)

    Promise.resolve().then(() => pool.query({
      text: 'SELECT 1', query_timeout: this.#timeoutMs
    })).then(() => {
      if (this.#epoch === request.epoch) this.#record(true)
      resolve(this.#latest)
    }, () => {
      if (this.#epoch === request.epoch) this.#record(false)
      resolve(this.#latest)
    }).finally(() => {
      clearTimeout(timer)
      if (this.#pending === request) this.#pending = null
    })

    // A deadline bounds the HTTP response even while pg waits for a connection.
    // Retain the in-flight slot until pg settles so repeated health requests
    // cannot accumulate an unbounded queue behind an unavailable database.
    return request.promise
  }

  #record(connected) {
    this.#latest = Object.freeze({ connected, checkedAt: this.#now() })
  }
}

module.exports = { DatabaseHealth }
