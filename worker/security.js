// Request-security helpers for the Portfolio API Worker (PO-1).
//
// Patterns reused from sibling projects:
//   - Bounded body read: KIL `src/lib/bounded-body.js` and Arkham `worker/app.js`
//     (declared Content-Length check, then a streamed byte count that cancels the
//     reader past the limit, then strict UTF-8 decode and JSON parse).
//   - Client keying: KIL/Arkham `limiterKey` (IPv4 address or IPv6 /64).
//   - Fail-closed budgets with client and site-wide windows: Arkham's
//     EmailBudgetLimiter policy shape. Portfolio stores the counters in its
//     existing D1 database instead of a Durable Object, so no new class migration
//     is needed and older Worker versions remain valid rollback targets.

export class HttpError extends Error {
  constructor(status, message, headers = {}) {
    super(message)
    this.status = status
    this.headers = headers
  }
}

// ── Response headers ─────────────────────────────────────────────────────────
// Every API response is private and uncacheable, including admin lead reads.
export const SECURITY_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store, private, max-age=0',
  'Pragma': 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'X-Robots-Tag': 'noindex, nofollow',
}

// ── Bounded JSON body ────────────────────────────────────────────────────────
export const MAX_JSON_KEYS = 20

/**
 * Reads and parses a JSON object body without buffering more than `limit` bytes.
 * Throws HttpError 415/413/400. Never calls request.text()/json().
 */
export async function readJsonBody(request, limit) {
  const type = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase()
  if (type !== 'application/json') throw new HttpError(415, 'Unsupported content type')

  const declared = request.headers.get('Content-Length')
  if (declared !== null) {
    if (!/^\d{1,15}$/.test(declared.trim())) throw new HttpError(400, 'Invalid request')
    if (Number(declared) > limit) throw new HttpError(413, 'Request too large')
  }
  if (!request.body) throw new HttpError(400, 'Invalid request')

  const reader = request.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => {})
      throw new HttpError(413, 'Request too large')
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength }

  let body
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new HttpError(400, 'Invalid request')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > MAX_JSON_KEYS) {
    throw new HttpError(400, 'Invalid request')
  }
  return body
}

// ── Client keys ──────────────────────────────────────────────────────────────
/** IPv4 address, or the IPv6 /64 prefix, so one client cannot rotate addresses within its allocation. */
export function limiterKey(ip) {
  const raw = String(ip || '').trim().toLowerCase()
  // IPv4-mapped IPv6 (::ffff:a.b.c.d) is the IPv4 client, not one shared ::/64 bucket.
  const mapped = raw.match(/^(?:0{0,4}:){0,5}:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/)
  if (mapped) return `v4:${mapped[1]}`
  if (!raw.includes(':')) return `v4:${raw || 'unknown'}`
  const [head, tail = ''] = raw.split('::')
  const h = head ? head.split(':') : []
  const t = raw.includes('::') ? (tail ? tail.split(':') : []) : []
  const groups = raw.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h
  const prefix = groups.slice(0, 4).map(g => (parseInt(g, 16) || 0).toString(16))
  return `v6:${prefix.join(':')}::/64`
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Opaque, non-reversible key for a client. The raw IP is never stored in D1.
 * LIMITER_SALT (optional secret) prevents offline enumeration of IPv4 hashes.
 */
export async function clientId(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || ''
  return (await sha256Hex(`${env.LIMITER_SALT || 'portfolio-limiter'}|${limiterKey(ip)}`)).slice(0, 32)
}

/** Constant-time string comparison via fixed-length digests. */
export async function constantTimeEqual(a, b) {
  const enc = new TextEncoder()
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(String(a))),
    crypto.subtle.digest('SHA-256', enc.encode(String(b))),
  ])
  const x = new Uint8Array(da)
  const y = new Uint8Array(db)
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}

// ── Authoritative budgets (D1) ───────────────────────────────────────────────
// D1 has a single primary, and each statement is an atomic upsert, so counts are
// exact across Cloudflare locations (the Rate Limiting binding is per-location
// and only a pre-filter). Counters are FIXED windows keyed by window start, not
// rolling windows: up to 2x a limit can pass across a window boundary.
// A budget that rejects is not incremented. Budgets are consumed in order, client
// first, so a client that is already limited never reaches the site-wide budgets.
// They are separate statements, not one transaction: when a later site-wide
// budget rejects, earlier budgets in the list have already been consumed.
//
// Counter-table growth (review M-1): every new client key inserts a row. Callers
// pass the site-wide budgets as `precheck`, a single read-only query that rejects
// before any write once a site-wide budget is exhausted. Together with Turnstile
// in front of /contact and /analyze, new rows are bounded by the site-wide limits
// (plus races between the precheck and the atomic consume, which still enforces
// every limit). The precheck is advisory; the atomic upsert remains authoritative.
// Owner-tunable; changes need no migration.
export const POLICIES = {
  contact_client:      { limit: 5,   windowSec: 10 * 60 },  // matches the previous KV limit
  contact_global_hour: { limit: 30,  windowSec: 60 * 60 },
  // Contact notifications only. Keeps a 20/day reserve under Resend's reported
  // 100/day plan for /analyze and canary alert mail (deduplicated, at most
  // about 12/day) and any other sender on the account. Not a total mail cap.
  contact_global_day:  { limit: 80,  windowSec: 24 * 60 * 60 },
  analyze_client:      { limit: 10,  windowSec: 60 * 60 },
  analyze_global_day:  { limit: 150, windowSec: 24 * 60 * 60 }, // Groq spend ceiling
  track_global_day:    { limit: 600, windowSec: 24 * 60 * 60 }, // KV write ceiling (free tier: 1,000/day)
  // Shared-key mode only. Each attempt reserves a unit before the key is compared
  // and a correct key refunds it, so parallel bursts cannot exceed the limit.
  admin_fail_client:   { limit: 10,  windowSec: 15 * 60 },
  admin_fail_global:   { limit: 100, windowSec: 15 * 60 },  // bounds rows from rotating clients
}

const UPSERT_SQL =
  `INSERT INTO rate_limits (key, count, expires_at) VALUES (?1, 1, ?2)
   ON CONFLICT(key) DO UPDATE SET count = count + 1 WHERE rate_limits.count < ?3
   RETURNING count`

function windowFor(policy, nowMs) {
  const nowSec = Math.floor(nowMs / 1000)
  const start = Math.floor(nowSec / policy.windowSec) * policy.windowSec
  return { start, end: start + policy.windowSec, retryAfter: Math.max(1, start + policy.windowSec - nowSec) }
}

function budgetKey(name, scope, start) {
  return `${name}:${scope}:${start}`
}

/**
 * Consumes one unit from each [policyName, scope] in order and stops at the first
 * exhausted budget. Returns {ok:true} | {ok:false, retryAfter}. Throws when D1 is
 * unavailable; callers turn that into a fail-closed 503.
 * `precheck` lists budgets (normally the site-wide ones) that are read first in one
 * query; if any is already exhausted, nothing is written.
 */
export async function consumeBudgets(env, entries, nowMs = Date.now(), { precheck = [] } = {}) {
  if (!env.DB) throw new Error('DB binding missing')
  if (precheck.length) {
    const checks = precheck.map(([name, scope]) => {
      const policy = POLICIES[name]
      if (!policy) throw new Error(`unknown policy ${name}`)
      const w = windowFor(policy, nowMs)
      return { key: budgetKey(name, scope, w.start), limit: policy.limit, retryAfter: w.retryAfter }
    })
    const placeholders = checks.map((_, i) => `?${i + 1}`).join(', ')
    const { results } = await env.DB.prepare(`SELECT key, count FROM rate_limits WHERE key IN (${placeholders})`)
      .bind(...checks.map(c => c.key))
      .all()
    const counts = new Map((results || []).map(r => [r.key, r.count]))
    const exhausted = checks.filter(c => (counts.get(c.key) || 0) >= c.limit)
    if (exhausted.length) return { ok: false, retryAfter: Math.max(...exhausted.map(c => c.retryAfter)) }
  }
  for (const [name, scope] of entries) {
    const policy = POLICIES[name]
    if (!policy) throw new Error(`unknown policy ${name}`)
    const w = windowFor(policy, nowMs)
    const row = await env.DB.prepare(UPSERT_SQL)
      .bind(budgetKey(name, scope, w.start), w.end, policy.limit)
      .first()
    if (!row) return { ok: false, retryAfter: w.retryAfter }
  }
  return { ok: true }
}

/** Reads a budget without consuming it. {exhausted:boolean, retryAfter}. Throws when D1 is unavailable. */
export async function peekBudget(env, name, scope, nowMs = Date.now()) {
  if (!env.DB) throw new Error('DB binding missing')
  const policy = POLICIES[name]
  const w = windowFor(policy, nowMs)
  const row = await env.DB.prepare('SELECT count FROM rate_limits WHERE key = ?1')
    .bind(budgetKey(name, scope, w.start))
    .first()
  return { exhausted: !!row && row.count >= policy.limit, retryAfter: w.retryAfter }
}

/**
 * Returns one unit to each budget (same window as the reservation). Used when a
 * reserved admin attempt turns out to be a correct key. Never goes below zero.
 */
export async function refundBudgets(env, entries, nowMs = Date.now()) {
  for (const [name, scope] of entries) {
    const w = windowFor(POLICIES[name], nowMs)
    await env.DB.prepare('UPDATE rate_limits SET count = count - 1 WHERE key = ?1 AND count > 0')
      .bind(budgetKey(name, scope, w.start))
      .run()
  }
}

export const PRUNE_BATCH = 5000
export const PRUNE_MAX_BATCHES = 4
export const COUNTER_ROWS_ALERT = 20000

/**
 * Deletes expired counters in bounded batches (at most PRUNE_BATCH x PRUNE_MAX_BATCHES
 * rows per run). Returns {deleted, batches}. Run daily from the scheduled handler.
 */
export async function pruneBudgets(env, nowMs = Date.now(), { batch = PRUNE_BATCH, maxBatches = PRUNE_MAX_BATCHES } = {}) {
  const nowSec = Math.floor(nowMs / 1000)
  let deleted = 0
  let batches = 0
  while (batches < maxBatches) {
    const res = await env.DB.prepare(
      `DELETE FROM rate_limits WHERE key IN (
         SELECT key FROM rate_limits WHERE expires_at <= ?1 LIMIT ?2)`
    ).bind(nowSec, batch).run()
    batches++
    const changes = Number(res?.meta?.changes) || 0
    deleted += changes
    if (changes < batch) break
  }
  return { deleted, batches }
}

/** Bounded row count (reads at most `cap` + 1 index entries). */
export async function countBudgetRows(env, cap = COUNTER_ROWS_ALERT) {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM (SELECT 1 FROM rate_limits LIMIT ?1)')
    .bind(cap + 1)
    .first()
  return Number(row?.n) || 0
}
