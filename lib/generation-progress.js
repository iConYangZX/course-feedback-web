'use strict'

function freezeSnapshot(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value)) freezeSnapshot(child)
  return value
}

// One instance belongs to one caller-scoped generation cache entry. This object
// only distributes progress; disconnecting a subscriber cannot cancel AI work.
class GenerationProgress {
  #latest = null
  #listeners = new Set()
  #closed = false

  get latest() {
    return this.#latest
  }

  // Every update is a complete JSON-compatible snapshot, not a partial patch.
  publish(snapshot) {
    if (this.#closed) return this.#latest
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw new TypeError('progress must be a snapshot object')
    }
    this.#latest = freezeSnapshot(structuredClone(snapshot))
    const published = this.#latest
    for (const subscription of [...this.#listeners]) {
      if (this.#listeners.has(subscription)) this.#notify(subscription.listener, published)
    }
    return published
  }

  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function')
    const subscription = { listener }
    if (!this.#closed) this.#listeners.add(subscription)
    if (this.#latest !== null) this.#notify(listener, this.#latest)
    return () => { this.#listeners.delete(subscription) }
  }

  // Call only after the generation settles. Retaining the final snapshot lets
  // a connection rejoining a completed cache entry see its last known stage.
  close() {
    this.#closed = true
    this.#listeners.clear()
  }

  #notify(listener, snapshot) {
    try {
      Promise.resolve(listener(snapshot)).catch(() => {})
    } catch {
      // A broken HTTP response or observer must not fail the shared AI task.
    }
  }
}

module.exports = { GenerationProgress }
