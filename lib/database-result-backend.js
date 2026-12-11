'use strict'

// Keys already include the authenticated owner and are SHA-256 digests from
// PersistentResultCache. No raw identity or provider credential is stored here.
function createDatabaseResultBackend(getPool, namespace) {
  if (typeof getPool !== 'function' || !/^[a-z-]+$/.test(namespace)) throw new TypeError('Invalid database cache configuration')
  const query = (text, values) => {
    const pool = getPool()
    if (!pool) throw new Error('Database result cache is not initialized')
    return pool.query({ text, values, query_timeout: 5000 })
  }
  return {
    async get(key) {
      const result = await query('select value from ai_result_cache where namespace = $1 and key_hash = $2', [namespace, key])
      return result.rows[0]?.value
    },
    async set(key, value, { maxEntries, maxBytes }) {
      const payload = JSON.stringify(value)
      await query(`insert into ai_result_cache (namespace, key_hash, value, size_bytes, updated_at)
        values ($1, $2, $3::jsonb, $4, now())
        on conflict (namespace, key_hash) do update
        set value = excluded.value, size_bytes = excluded.size_bytes, updated_at = now()`,
      [namespace, key, payload, Buffer.byteLength(payload)])
      // Bound storage independently for facts, student results and checkpoints.
      // Ordering also makes equal timestamps deterministic across deployments.
      await query(`delete from ai_result_cache where namespace = $1 and key_hash in (
        select key_hash from (
          select key_hash, row_number() over (order by updated_at desc, key_hash) as entry_number,
          sum(size_bytes) over (order by updated_at desc, key_hash) as total_bytes
          from ai_result_cache where namespace = $1
        ) ranked where entry_number > $2 or total_bytes > $3
      )`, [namespace, maxEntries, maxBytes])
    },
    async delete(key) {
      const result = await query('delete from ai_result_cache where namespace = $1 and key_hash = $2', [namespace, key])
      return result.rowCount > 0
    }
  }
}

module.exports = { createDatabaseResultBackend }
