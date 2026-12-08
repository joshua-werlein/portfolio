// Test doubles for the Portfolio Worker. Synthetic data only; no network access.
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const MIGRATIONS = fileURLToPath(new URL('../migrations/', import.meta.url))

/** Minimal D1 binding over node:sqlite, schema built from the real migration files. */
export function createD1() {
  const db = new DatabaseSync(':memory:')
  for (const file of readdirSync(MIGRATIONS).filter(f => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'))
  }
  const d1 = {
    raw: db,
    fail: false,
    queries: [],
    prepare(sql) {
      let params = []
      const guard = () => {
        if (d1.fail) throw new Error('D1_ERROR: simulated outage')
        d1.queries.push(sql)
      }
      const stmt = {
        bind(...args) {
          if (args.some(a => a === undefined)) throw new Error('D1_TYPE_ERROR: undefined binding')
          params = args
          return stmt
        },
        async first(col) {
          guard()
          const row = db.prepare(sql).get(...params)
          if (!row) return null
          return col ? row[col] : { ...row }
        },
        async all() {
          guard()
          return { success: true, results: db.prepare(sql).all(...params).map(r => ({ ...r })) }
        },
        async run() {
          guard()
          const r = db.prepare(sql).run(...params)
          return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }
        },
      }
      return stmt
    },
  }
  return d1
}

export function createKV() {
  const store = new Map()
  return {
    store,
    puts: 0,
    async get(key) { return store.has(key) ? store.get(key) : null },
    async put(key, value) { this.puts++; store.set(key, String(value)) },
  }
}

/** Rate Limiting binding double: `limit` requests per key, ever. */
export function createLimiter(limit) {
  const counts = new Map()
  return {
    calls: 0,
    async limit({ key }) {
      this.calls++
      const n = (counts.get(key) || 0) + 1
      counts.set(key, n)
      return { success: n <= limit }
    },
  }
}

export const ADMIN_KEY = 'test-admin-key-0123456789abcdef-synthetic'
export const ORIGIN = 'https://joshuawerlein.com'
export const HOST = 'api.joshuawerlein.com'

export function createEnv(overrides = {}) {
  return {
    DB: createD1(),
    ANALYTICS: createKV(),
    ANALYZE_LIMITER: createLimiter(1000),
    CONTACT_LIMITER: createLimiter(1000),
    TRACK_LIMITER: createLimiter(1000),
    ALLOWED_ORIGIN: ORIGIN,
    ADMIN_KEY,
    GROQ_API_KEY: 'test-groq',
    RESEND_API_KEY: 'test-resend',
    TURNSTILE_SECRET_KEY: 'test-turnstile',
    LIMITER_SALT: 'test-salt',
    ...overrides,
  }
}

export function createCtx() {
  const pending = []
  return { pending, waitUntil(p) { pending.push(p) }, async flush() { await Promise.all(pending) } }
}

export function req(path, { method = 'GET', body, headers = {}, host = HOST, ip = '198.51.100.7', origin = ORIGIN } = {}) {
  const h = new Headers({ 'CF-Connecting-IP': ip, ...headers })
  if (origin) h.set('Origin', origin)
  let payload = body
  if (body !== undefined && typeof body !== 'string' && !(body instanceof ReadableStream)) {
    payload = JSON.stringify(body)
    if (!h.has('Content-Type')) h.set('Content-Type', 'application/json')
  }
  const init = { method, headers: h, body: payload }
  if (payload instanceof ReadableStream) init.duplex = 'half'
  return new Request(`https://${host}${path}`, init)
}

/**
 * Replaces globalThis.fetch with a router for the Worker's upstreams.
 * handlers: { turnstile, groq, resend, jwks } -> (request) => Response | throws
 */
export function mockFetch(handlers = {}) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url
    calls.push({ url, init })
    const pick =
      url.startsWith('https://challenges.cloudflare.com/') ? handlers.turnstile
        : url.startsWith('https://api.groq.com/') ? handlers.groq
          : url.startsWith('https://api.resend.com/') ? handlers.resend
            : url.includes('/cdn-cgi/access/certs') ? handlers.jwks
              : null
    if (!pick) throw new Error(`unexpected fetch ${url}`)
    return pick({ url, init })
  }
  return {
    calls,
    count: prefix => calls.filter(c => c.url.startsWith(prefix)).length,
    restore() { globalThis.fetch = original },
  }
}

export const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })

/** Synthetic siteverify: a token "contact-…" was minted for action "contact", anything else for "job_fit". */
export const turnstileOk = ({ init } = {}) => {
  const token = init?.body ? new URLSearchParams(init.body).get('response') || '' : ''
  return jsonResponse({ success: true, hostname: 'joshuawerlein.com', action: token.startsWith('contact-') ? 'contact' : 'job_fit' })
}

export const groqOk = () => jsonResponse({
  choices: [{
    finish_reason: 'stop',
    message: { content: JSON.stringify({ score: 80, summary: 's', strengths: ['a'], gaps: ['b'], recommendation: 'r' }) },
  }],
})

export function seedLeads(env, n) {
  const stmt = env.DB.raw.prepare(
    "INSERT INTO leads (name, email, subject, message, status, notes) VALUES (?, ?, ?, ?, 'new', ?)")
  for (let i = 1; i <= n; i++) {
    stmt.run(`Synthetic ${i}`, `lead${i}@example.test`, `Subject ${i}`, `Synthetic message ${i}`, `note ${i}`)
  }
}

// ── Cloudflare Access JWT fixtures ──────────────────────────────────────────
const b64url = bytes => Buffer.from(bytes).toString('base64url')

export async function createAccessIssuer(kid = 'kid-1') {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify'])
  const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid, alg: 'RS256', use: 'sig' }
  return {
    kid,
    jwk,
    async sign(claims, header = {}) {
      const h = b64url(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT', ...header }))
      const p = b64url(JSON.stringify(claims))
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${h}.${p}`))
      return `${h}.${p}.${b64url(new Uint8Array(sig))}`
    },
  }
}
