// PO-1 regression tests for the Portfolio API Worker. Run: npm test
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import worker from '../portfolio-worker.js'
import { resetJwksCache } from '../worker/access.js'
import { POLICIES, limiterKey, PRUNE_BATCH, PRUNE_MAX_BATCHES, COUNTER_ROWS_ALERT } from '../worker/security.js'
import {
  createEnv, createCtx, createLimiter, req, mockFetch, jsonResponse, turnstileOk, groqOk,
  seedLeads, createAccessIssuer, ADMIN_KEY, ORIGIN,
} from './harness.mjs'

let env, ctx, net
const call = async request => worker.fetch(request, env, ctx)
const body = async res => res.json()
const admin = (path, opts = {}) => req(path, { ...opts, headers: { 'x-admin-key': ADMIN_KEY, ...(opts.headers || {}) } })
const contactBody = (i = 1) => ({ name: `Synthetic ${i}`, email: `person${i}@example.test`, subject: 'Hello', message: 'This is a synthetic message for testing.', turnstileToken: `contact-tok-${i}` })
const jobDescription = 'Synthetic job description for a backend engineer role. '.repeat(3)

beforeEach(() => {
  env = createEnv()
  ctx = createCtx()
  net = mockFetch({ turnstile: turnstileOk, groq: groqOk, resend: () => jsonResponse({ id: 'x' }) })
  resetJwksCache()
})
afterEach(() => net.restore())

describe('ingress, CORS and cache headers', () => {
  it('rejects hostnames outside the allowlist before any work', async () => {
    const res = await call(req('/contact', { method: 'POST', body: contactBody(), host: 'portfolio-worker.example.workers.dev' }))
    assert.equal(res.status, 404)
    assert.equal(env.DB.queries.length, 0)
  })

  it('answers preflight for the allowed origin only', async () => {
    const ok = await call(req('/contact', { method: 'OPTIONS' }))
    assert.equal(ok.status, 204)
    assert.equal(ok.headers.get('Access-Control-Allow-Origin'), ORIGIN)
    assert.equal(ok.headers.get('Access-Control-Allow-Credentials'), null)
    const bad = await call(req('/contact', { method: 'OPTIONS', origin: 'https://evil.example' }))
    assert.equal(bad.headers.get('Access-Control-Allow-Origin'), null)
    assert.equal(bad.headers.get('Vary'), 'Origin')
  })

  it('allows credentials only on admin paths', async () => {
    const res = await call(req('/leads', { method: 'OPTIONS' }))
    assert.equal(res.headers.get('Access-Control-Allow-Credentials'), 'true')
    assert.match(res.headers.get('Access-Control-Allow-Headers'), /X-Requested-With/)
  })

  it('answers admin preflight without requiring identity (Access bypasses OPTIONS to the Worker)', async () => {
    env.ADMIN_AUTH_MODE = 'access'
    const res = await call(req('/leads/1', { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'PATCH' } }))
    assert.equal(res.status, 204)
    assert.match(res.headers.get('Access-Control-Allow-Methods'), /PATCH/)
  })

  it('marks every response private and uncacheable', async () => {
    for (const r of [req('/nope'), admin('/leads'), req('/leads')]) {
      const res = await call(r)
      assert.match(res.headers.get('Cache-Control'), /no-store/)
      assert.match(res.headers.get('Cache-Control'), /private/)
      assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff')
    }
  })

  it('returns 404 for unknown routes and wrong methods', async () => {
    assert.equal((await call(req('/contact'))).status, 404)
    assert.equal((await call(admin('/leads', { method: 'DELETE' }))).status, 404)
  })
})

describe('bounded request bodies (read before parse)', () => {
  it('refuses an oversized declared Content-Length without reading the body', async () => {
    let pulled = 0
    const stream = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(1024)) } })
    const res = await call(req('/contact', {
      method: 'POST', body: stream,
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(16 * 1024 + 1) },
    }))
    assert.equal(res.status, 413)
    assert.ok(pulled <= 1, `pulled ${pulled}`)
  })

  it('stops reading a chunked body once it passes the limit', async () => {
    let pulled = 0
    const chunk = new Uint8Array(1024).fill(0x20)
    const stream = new ReadableStream({ pull(c) { pulled++; c.enqueue(chunk) } }) // endless
    const res = await call(req('/contact', { method: 'POST', body: stream, headers: { 'Content-Type': 'application/json' } }))
    assert.equal(res.status, 413)
    assert.ok(pulled <= 16 + 3, `pulled ${pulled} chunks`)
    assert.equal(env.DB.queries.length, 0)
  })

  it('applies the 1 KB limit to /track', async () => {
    const res = await call(req('/track', { method: 'POST', body: { event: 'site_visit', pad: 'x'.repeat(1100) } }))
    assert.equal(res.status, 413)
    assert.equal(env.ANALYTICS.puts, 0)
  })

  it('rejects wrong content types, malformed lengths, bad JSON, non-objects and invalid UTF-8', async () => {
    const post = (b, headers) => call(req('/contact', { method: 'POST', body: b, headers }))
    assert.equal((await post('{}', { 'Content-Type': 'text/plain' })).status, 415)
    assert.equal((await post('{}', { 'Content-Type': 'application/json', 'Content-Length': 'abc' })).status, 400)
    assert.equal((await post('{nope', { 'Content-Type': 'application/json' })).status, 400)
    assert.equal((await post('[1,2]', { 'Content-Type': 'application/json' })).status, 400)
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, 1]))
    assert.equal((await post(JSON.stringify(many), { 'Content-Type': 'application/json' })).status, 400)
    const badUtf8 = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([0x7b, 0xff, 0x7d])); c.close() } })
    assert.equal((await post(badUtf8, { 'Content-Type': 'application/json' })).status, 400)
  })
})

describe('POST /contact', () => {
  it('stores the lead, counts it and sends an escaped notification', async () => {
    const res = await call(req('/contact', { method: 'POST', body: { ...contactBody(), name: '<b>Synthetic</b>' } }))
    assert.equal(res.status, 200)
    assert.deepEqual(await body(res), { success: true })
    const rows = env.DB.raw.prepare('SELECT name, email, status FROM leads').all()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].email, 'person1@example.test')
    assert.equal(env.ANALYTICS.store.get('contact_submissions'), '1')
    const mail = net.calls.find(c => c.url.startsWith('https://api.resend.com/'))
    assert.ok(JSON.parse(mail.init.body).html.includes('&lt;b&gt;Synthetic&lt;/b&gt;'))
  })

  it('stores no raw IP addresses in the budget table', async () => {
    await call(req('/contact', { method: 'POST', body: contactBody() }))
    const keys = env.DB.raw.prepare('SELECT key FROM rate_limits').all().map(r => r.key).join(' ')
    assert.ok(!keys.includes('198.51.100.7'))
  })

  it('rejects non-string fields', async () => {
    const res = await call(req('/contact', { method: 'POST', body: { ...contactBody(), name: { x: 1 } } }))
    assert.equal(res.status, 400)
  })

  it('limits each client authoritatively with Retry-After', async () => {
    for (let i = 0; i < POLICIES.contact_client.limit; i++) {
      assert.equal((await call(req('/contact', { method: 'POST', body: contactBody(i) }))).status, 200)
    }
    const res = await call(req('/contact', { method: 'POST', body: contactBody(9) }))
    assert.equal(res.status, 429)
    assert.ok(Number(res.headers.get('Retry-After')) > 0)
    assert.equal((await call(req('/contact', { method: 'POST', body: contactBody(9), ip: '203.0.113.9' }))).status, 200)
  })

  it('treats one IPv6 /64 as one client', () => {
    assert.equal(limiterKey('2001:db8:1:2::1'), limiterKey('2001:db8:1:2:ffff::9'))
    assert.notEqual(limiterKey('2001:db8:1:2::1'), limiterKey('2001:db8:1:3::1'))
  })

  it('rejected client attempts do not drain the site-wide budget', async () => {
    for (let i = 0; i < 20; i++) await call(req('/contact', { method: 'POST', body: contactBody(i) }))
    const row = env.DB.raw.prepare("SELECT count FROM rate_limits WHERE key LIKE 'contact_global_hour:%'").get()
    assert.equal(row.count, POLICIES.contact_client.limit)
  })

  it('enforces the site-wide hourly budget across clients', async () => {
    const limit = POLICIES.contact_global_hour.limit
    for (let i = 0; i < limit; i++) {
      assert.equal((await call(req('/contact', { method: 'POST', body: contactBody(i), ip: `192.0.2.${i + 1}` }))).status, 200)
    }
    assert.equal((await call(req('/contact', { method: 'POST', body: contactBody(), ip: '192.0.2.250' }))).status, 429)
    assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM leads').get().n, limit)
  })

  it('fails closed when the budget store is unavailable', async () => {
    env.DB.fail = true
    const res = await call(req('/contact', { method: 'POST', body: contactBody() }))
    assert.equal(res.status, 503)
    assert.ok(res.headers.get('Retry-After'))
    assert.equal(net.count('https://api.resend.com/'), 0)
  })

  it('rejects control characters in single-line fields but keeps message line breaks', async () => {
    for (const bad of [
      { name: 'Synthetic\r\nBcc: x@example.test' },
      { subject: 'Hi\nthere' },
      { email: 'person1@example.test\u0000' },
      { subject: 'Line separator' },
      { message: 'Bell \u0007 in message' },
    ]) {
      const res = await call(req('/contact', { method: 'POST', body: { ...contactBody(), ...bad } }))
      assert.equal(res.status, 400, JSON.stringify(bad))
    }
    assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 0)
    assert.equal(net.count('https://api.resend.com/'), 0)
    const ok = await call(req('/contact', { method: 'POST', body: { ...contactBody(), message: 'Line one\r\nLine two\twith tab' } }))
    assert.equal(ok.status, 200)
  })

  it('still saves the lead when no mail key is configured (local development)', async () => {
    delete env.RESEND_API_KEY
    assert.equal((await call(req('/contact', { method: 'POST', body: contactBody() }))).status, 200)
    assert.equal(net.count('https://api.resend.com/'), 0)
  })
})

describe('POST /analyze', () => {
  const analyze = (extra = {}, opts = {}) =>
    call(req('/analyze', { method: 'POST', body: { jobDescription, turnstileToken: 'tok', ...extra }, ...opts }))

  it('returns the parsed analysis and counts it', async () => {
    const res = await analyze()
    assert.equal(res.status, 200)
    assert.equal((await body(res)).score, 80)
    assert.equal(env.ANALYTICS.store.get('analyze_count'), '1')
  })

  it('requires a Turnstile token and rejects a failed or mismatched challenge before any budget', async () => {
    assert.equal((await analyze({ turnstileToken: undefined })).status, 403)
    net.restore()
    net = mockFetch({ turnstile: () => jsonResponse({ success: true, hostname: 'other.example', action: 'job_fit' }), groq: groqOk })
    assert.equal((await analyze()).status, 403)
    assert.equal(net.count('https://api.groq.com/'), 0)
    assert.equal(env.ANALYZE_LIMITER.calls, 0)
    assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM rate_limits').get().n, 0)
  })

  it('fails closed when Turnstile is unreachable', async () => {
    net.restore()
    net = mockFetch({ turnstile: () => { throw new DOMException('timeout', 'TimeoutError') }, groq: groqOk })
    assert.equal((await analyze()).status, 503)
    assert.equal(net.count('https://api.groq.com/'), 0)
  })

  it('fails closed when the pre-filter binding is missing', async () => {
    delete env.ANALYZE_LIMITER
    assert.equal((await analyze()).status, 503)
    assert.equal(net.count('https://api.groq.com/'), 0)
  })

  it('honours the pre-filter and the authoritative daily Groq budget', async () => {
    env.ANALYZE_LIMITER = createLimiter(0)
    assert.equal((await analyze()).status, 429)
    env.ANALYZE_LIMITER = createLimiter(1000)
    const window = Math.floor(Date.now() / 1000 / POLICIES.analyze_global_day.windowSec) * POLICIES.analyze_global_day.windowSec
    env.DB.raw.prepare('INSERT INTO rate_limits (key, count, expires_at) VALUES (?, ?, ?)')
      .run(`analyze_global_day:site:${window}`, POLICIES.analyze_global_day.limit, window + 86400)
    assert.equal((await analyze()).status, 429)
    assert.equal(net.count('https://api.groq.com/'), 0)
  })

  it('reports a Groq timeout as 504 and alerts once', async () => {
    net.restore()
    net = mockFetch({ turnstile: turnstileOk, groq: () => { throw new DOMException('t', 'TimeoutError') }, resend: () => jsonResponse({}) })
    assert.equal((await analyze()).status, 504)
    await ctx.flush()
    assert.equal(net.count('https://api.resend.com/'), 1)
  })

  it('does not relay upstream Groq status codes to visitors', async () => {
    for (const [upstream, expected] of [[401, 502], [400, 502], [500, 502], [429, 503]]) {
      net.restore()
      net = mockFetch({ turnstile: turnstileOk, groq: () => jsonResponse({ error: { code: 'x' } }, upstream), resend: () => jsonResponse({}) })
      const res = await analyze({}, { ip: `192.0.2.${upstream % 250}` })
      assert.equal(res.status, expected, `upstream ${upstream}`)
      assert.deepEqual(Object.keys(await body(res)), ['error'])
    }
  })

  it('returns only typed, bounded analysis fields and rejects malformed model output', async () => {
    const groqWith = content => () => jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }] })
    net.restore()
    net = mockFetch({
      turnstile: turnstileOk,
      groq: groqWith({ score: 140.4, summary: ' s ', strengths: ['a', 7, 'x'.repeat(5000), ...Array(20).fill('y')], gaps: [], recommendation: 'r', extra: '<script>' }),
    })
    const res = await analyze()
    assert.equal(res.status, 200)
    const data = await body(res)
    assert.deepEqual(Object.keys(data).sort(), ['gaps', 'recommendation', 'score', 'strengths', 'summary'])
    assert.equal(data.score, 100)
    assert.equal(data.summary, 's')
    assert.equal(data.strengths.length, 8)
    assert.ok(data.strengths.every(s => typeof s === 'string' && s.length <= 1000))

    for (const bad of [{ score: '80', summary: 's', strengths: [], gaps: [], recommendation: 'r' }, { score: 80, summary: { x: 1 }, strengths: [], gaps: [], recommendation: 'r' }, [1, 2]]) {
      net.restore()
      net = mockFetch({ turnstile: turnstileOk, groq: groqWith(bad), resend: () => jsonResponse({}) })
      assert.equal((await analyze({}, { ip: '203.0.113.50' })).status, 500, JSON.stringify(bad))
    }
  })

  it('rejects descriptions that are too long', async () => {
    assert.equal((await analyze({ jobDescription: 'x'.repeat(6001) })).status, 400)
  })
})

describe('POST /track', () => {
  it('increments allowlisted counters', async () => {
    for (const event of ['site_visit', 'resume_view', 'resume_download']) {
      assert.equal((await call(req('/track', { method: 'POST', body: { event } }))).status, 200)
    }
    await call(req('/track', { method: 'POST', body: { event: 'project_click', project: 'kilcon' } }))
    assert.equal(env.ANALYTICS.store.get('site_visits'), '1')
    assert.equal(env.ANALYTICS.store.get('resume_views'), '1')
    assert.equal(env.ANALYTICS.store.get('resume_downloads'), '1')
    assert.equal(env.ANALYTICS.store.get('project_click_kilcon'), '1')
  })

  it('rejects unknown events and projects without touching KV or budgets', async () => {
    assert.equal((await call(req('/track', { method: 'POST', body: { event: 'x' } }))).status, 400)
    assert.equal((await call(req('/track', { method: 'POST', body: { event: 'project_click', project: 'nope' } }))).status, 400)
    assert.equal(env.ANALYTICS.puts, 0)
    assert.equal(env.TRACK_LIMITER.calls, 0)
  })

  it('drops writes when the pre-filter denies, is missing, or the budget store is down', async () => {
    env.TRACK_LIMITER = createLimiter(0)
    assert.equal((await call(req('/track', { method: 'POST', body: { event: 'site_visit' } }))).status, 429)
    delete env.TRACK_LIMITER
    assert.equal((await call(req('/track', { method: 'POST', body: { event: 'site_visit' } }))).status, 503)
    env.TRACK_LIMITER = createLimiter(1000)
    env.DB.fail = true
    assert.equal((await call(req('/track', { method: 'POST', body: { event: 'site_visit' } }))).status, 503)
    assert.equal(env.ANALYTICS.puts, 0)
  })
})

describe('admin shared-key mode', () => {
  it('requires a key and does not count a missing key as a failure', async () => {
    assert.equal((await call(req('/leads'))).status, 401)
    assert.equal((await call(req('/admin/session'))).status, 401)
    assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM rate_limits').get().n, 0)
  })

  it('accepts the correct key', async () => {
    const res = await call(admin('/admin/session'))
    assert.equal(res.status, 200)
    assert.deepEqual(await body(res), { ok: true, mode: 'key' })
  })

  it('locks a client out after repeated wrong keys, even for the correct key', async () => {
    for (let i = 0; i < POLICIES.admin_fail_client.limit; i++) {
      assert.equal((await call(req('/leads', { headers: { 'x-admin-key': `wrong-${i}` } }))).status, 401)
    }
    const locked = await call(admin('/leads'))
    assert.equal(locked.status, 429)
    assert.ok(locked.headers.get('Retry-After'))
    assert.equal((await call(admin('/leads', { ip: '203.0.113.50' }))).status, 200)
  })

  it('disables admin when the key is missing or shorter than 32 characters', async () => {
    env.ADMIN_KEY = 'short'
    assert.equal((await call(req('/leads', { headers: { 'x-admin-key': 'short' } }))).status, 503)
    delete env.ADMIN_KEY
    assert.equal((await call(req('/leads', { headers: { 'x-admin-key': '' } }))).status, 503)
  })

  it('accepts an explicit "key" mode and fails closed on any other configured mode', async () => {
    env.ADMIN_AUTH_MODE = 'key'
    assert.equal((await call(admin('/admin/session'))).status, 200)
    for (const typo of ['Access', 'acess', 'none', ' access']) {
      env.ADMIN_AUTH_MODE = typo
      assert.equal((await call(admin('/admin/session'))).status, 503, typo)
      assert.equal((await call(admin('/leads'))).status, 503, typo)
    }
  })

  it('has no interactive login entry in key mode', async () => {
    assert.equal((await call(admin('/admin/login'))).status, 404)
  })

  it('fails closed when the lockout store is unavailable', async () => {
    env.DB.fail = true
    assert.equal((await call(admin('/leads'))).status, 503)
  })
})

describe('lead access: projection, pagination, updates', () => {
  it('lists summary columns only, newest first, in bounded pages', async () => {
    seedLeads(env, 60)
    const res = await call(admin('/leads'))
    const data = await body(res)
    assert.equal(data.leads.length, 25)
    assert.deepEqual(Object.keys(data.leads[0]).sort(), ['created_at', 'email', 'id', 'name', 'status', 'subject'])
    assert.equal(data.leads[0].id, 60)
    assert.equal(data.next_cursor, '36')
  })

  it('walks every lead exactly once with keyset cursors', async () => {
    seedLeads(env, 120)
    const seen = []
    let cursor = null
    let pages = 0
    do {
      const data = await body(await call(admin(`/leads?limit=50${cursor ? `&cursor=${cursor}` : ''}`)))
      assert.ok(data.leads.length <= 50)
      seen.push(...data.leads.map(l => l.id))
      cursor = data.next_cursor
      pages++
    } while (cursor && pages < 10)
    assert.equal(pages, 3)
    assert.equal(new Set(seen).size, 120)
  })

  it('rejects out-of-range limits and malformed cursors', async () => {
    for (const qs of ['limit=0', 'limit=51', 'limit=1000', 'limit=abc', 'cursor=0', 'cursor=-1', 'cursor=1e3', 'cursor=99999999999999999']) {
      assert.equal((await call(admin(`/leads?${qs}`))).status, 400, qs)
    }
  })

  it('returns message and notes for one lead', async () => {
    seedLeads(env, 3)
    const data = await body(await call(admin('/leads/2')))
    assert.equal(data.lead.message, 'Synthetic message 2')
    assert.equal(data.lead.notes, 'note 2')
    assert.equal((await call(admin('/leads/99'))).status, 404)
    assert.equal((await call(admin('/leads/abc'))).status, 404)
    assert.equal((await call(req('/leads/2'))).status, 401)
  })

  it('validates and applies updates', async () => {
    seedLeads(env, 1)
    const patch = (b, id = 1) => call(admin(`/leads/${id}`, { method: 'PATCH', body: b }))
    assert.equal((await patch({ status: 'contacted', notes: 'synthetic follow-up' })).status, 200)
    const row = env.DB.raw.prepare('SELECT status, notes FROM leads WHERE id = 1').get()
    assert.equal(row.status, 'contacted')
    assert.equal(row.notes, 'synthetic follow-up')
    assert.equal((await patch({ status: 'pwned' })).status, 400)
    assert.equal((await patch({ notes: 'x'.repeat(4001) })).status, 400)
    assert.equal((await patch({ notes: 5 })).status, 400)
    assert.equal((await patch({})).status, 400)
    assert.equal((await patch({ status: 'closed' }, 42)).status, 404)
  })
})

describe('analytics summary', () => {
  it('requires admin and returns bounded counters', async () => {
    assert.equal((await call(req('/analytics'))).status, 401)
    env.ANALYTICS.store.set('site_visits', '7')
    const data = await body(await call(admin('/analytics')))
    assert.equal(data.site_visits, 7)
    assert.equal(Object.keys(data.project_clicks).length, 6)
  })
})

describe('admin Cloudflare Access mode', () => {
  const TEAM = 'https://synthetic-team.cloudflareaccess.com'
  const AUD = 'synthetic-audience-tag'
  let issuer
  const now = () => Math.floor(Date.now() / 1000)
  const claims = (extra = {}) => ({ iss: TEAM, aud: [AUD], email: 'owner@example.test', exp: now() + 300, nbf: now() - 5, iat: now() - 5, ...extra })
  const withJwt = (token, opts = {}) => req('/admin/session', { ...opts, headers: { 'Cf-Access-Jwt-Assertion': token, ...(opts.headers || {}) } })

  beforeEach(async () => {
    issuer = await createAccessIssuer()
    Object.assign(env, { ADMIN_AUTH_MODE: 'access', ACCESS_TEAM_DOMAIN: 'synthetic-team.cloudflareaccess.com', ACCESS_AUD: AUD, ADMIN_EMAILS: 'Owner@example.test' })
    net.restore()
    net = mockFetch({ jwks: () => jsonResponse({ keys: [issuer.jwk] }) })
  })

  it('accepts a valid token for an allowlisted email', async () => {
    const res = await call(withJwt(await issuer.sign(claims())))
    assert.equal(res.status, 200)
    assert.deepEqual(await body(res), { ok: true, mode: 'access' })
  })

  it('top-level /admin/login redirects a verified identity back to the configured origin only', async () => {
    const token = await issuer.sign(claims())
    const res = await call(req('/admin/login?return=https://evil.example', { origin: null, headers: { 'Cf-Access-Jwt-Assertion': token } }))
    assert.equal(res.status, 302)
    assert.equal(res.headers.get('Location'), `${ORIGIN}/#admin`)
    assert.match(res.headers.get('Cache-Control'), /no-store/)
    assert.equal((await call(req('/admin/login', { origin: null }))).status, 401)
    env.ALLOWED_ORIGIN = 'http://joshuawerlein.com'
    assert.equal((await call(req('/admin/login', { origin: null, headers: { 'Cf-Access-Jwt-Assertion': token } }))).status, 503)
  })

  it('ignores the shared key in Access mode', async () => {
    assert.equal((await call(admin('/admin/session'))).status, 401)
  })

  it('rejects wrong issuer, audience, expiry, not-before and email', async () => {
    for (const bad of [
      { iss: 'https://other.cloudflareaccess.com' },
      { aud: ['other-aud'] },
      { exp: now() - 120 },
      { nbf: now() + 600 },
    ]) {
      assert.equal((await call(withJwt(await issuer.sign(claims(bad))))).status, 401, JSON.stringify(bad))
    }
    // A valid identity that is not allowlisted is a 403 (not a session problem), never data.
    for (const bad of [{ email: 'stranger@example.test' }, { email: undefined }]) {
      const res = await call(withJwt(await issuer.sign(claims(bad))))
      assert.equal(res.status, 403, JSON.stringify(bad))
      assert.equal((await body(res)).ok, undefined)
    }
  })

  it('rejects forged, unsigned and malformed tokens', async () => {
    const other = await createAccessIssuer('kid-1')
    assert.equal((await call(withJwt(await other.sign(claims())))).status, 401)
    const [h, p] = (await issuer.sign(claims())).split('.')
    const none = `${Buffer.from(JSON.stringify({ alg: 'none', kid: 'kid-1' })).toString('base64url')}.${p}.`
    assert.equal((await call(withJwt(none))).status, 401)
    assert.equal((await call(withJwt(`${h}.${p}`))).status, 401)
    assert.equal((await call(req('/admin/session'))).status, 401)
  })

  it('refetches keys once for an unknown kid (rotation)', async () => {
    await call(withJwt(await issuer.sign(claims())))
    const rotated = await createAccessIssuer('kid-2')
    net.restore()
    net = mockFetch({ jwks: () => jsonResponse({ keys: [issuer.jwk, rotated.jwk] }) })
    resetJwksCache()
    assert.equal((await call(withJwt(await rotated.sign(claims())))).status, 200)
  })

  it('fails closed when keys are unavailable or configuration is incomplete', async () => {
    net.restore()
    net = mockFetch({ jwks: () => jsonResponse({}, 500) })
    assert.equal((await call(withJwt(await issuer.sign(claims())))).status, 503)
    delete env.ACCESS_AUD
    assert.equal((await call(withJwt(await issuer.sign(claims())))).status, 503)
  })
})

describe('scheduled job', () => {
  it('keeps the Groq canary and prunes only expired budget rows', async () => {
    const at = Date.UTC(2026, 11, 7, 14) // the 7th: canary day
    const past = Math.floor(at / 1000) - 10
    const ins = env.DB.raw.prepare('INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 1, ?)')
    ins.run('old', past)
    ins.run('live', past + 3600)
    await worker.scheduled({ scheduledTime: at }, env, ctx)
    await ctx.flush()
    assert.equal(net.count('https://api.groq.com/'), 1)
    assert.deepEqual(env.DB.raw.prepare('SELECT key FROM rate_limits').all().map(r => r.key), ['live'])
  })

  it('alerts when the canary fails and still prunes', async () => {
    net.restore()
    net = mockFetch({ groq: () => jsonResponse({ error: { code: 'x' } }, 500), resend: () => jsonResponse({}) })
    env.DB.raw.prepare('INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 1, ?)').run('old', 1)
    await worker.scheduled({ scheduledTime: Date.UTC(2026, 11, 1, 14) }, env, ctx)
    await ctx.flush()
    assert.equal(net.count('https://api.resend.com/'), 1)
    assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM rate_limits').get().n, 0)
  })
})

// ── Round 4: review M-1, L-1, L-2 and informational fixes ────────────────────
describe('round 4: /contact Turnstile and pre-filter (M-1)', () => {
  const contact = (extra = {}, opts = {}) => call(req('/contact', { method: 'POST', body: { ...contactBody(), ...extra }, ...opts }))
  const rows = () => env.DB.raw.prepare('SELECT COUNT(*) AS n FROM rate_limits').get().n
  const leads = () => env.DB.raw.prepare('SELECT COUNT(*) AS n FROM leads').get().n

  it('requires a token and rejects a failed, wrong-host or wrong-action challenge before any D1 write', async () => {
    assert.equal((await contact({ turnstileToken: undefined })).status, 403)
    assert.equal((await contact({ turnstileToken: 'x'.repeat(2049) })).status, 403)
    assert.equal((await contact({ turnstileToken: 'tok-minted-for-job-fit' })).status, 403) // action job_fit
    for (const verdict of [
      { success: false, hostname: 'joshuawerlein.com', action: 'contact' },
      { success: true, hostname: 'other.example', action: 'contact' },
      { success: true, hostname: 'joshuawerlein.com' },
    ]) {
      net.restore()
      net = mockFetch({ turnstile: () => jsonResponse(verdict), resend: () => jsonResponse({}) })
      assert.equal((await contact()).status, 403, JSON.stringify(verdict))
    }
    assert.equal(rows(), 0)
    assert.equal(leads(), 0)
    assert.equal(net.count('https://api.resend.com/'), 0)
  })

  it('sends the action-pinned token and client IP to siteverify', async () => {
    assert.equal((await contact()).status, 200)
    const verify = net.calls.find(c => c.url.startsWith('https://challenges.cloudflare.com/'))
    const params = new URLSearchParams(verify.init.body)
    assert.equal(params.get('response'), 'contact-tok-1')
    assert.equal(params.get('remoteip'), '198.51.100.7')
  })

  it('fails closed when Turnstile is unreachable or unconfigured', async () => {
    net.restore()
    net = mockFetch({ turnstile: () => { throw new DOMException('timeout', 'TimeoutError') } })
    const res = await contact()
    assert.equal(res.status, 503)
    assert.ok(res.headers.get('Retry-After'))
    delete env.TURNSTILE_SECRET_KEY
    assert.equal((await contact()).status, 503)
    assert.equal(leads(), 0)
  })

  it('applies the CONTACT_LIMITER pre-filter before calling Turnstile, and fails closed without it', async () => {
    env.CONTACT_LIMITER = createLimiter(0)
    const res = await contact()
    assert.equal(res.status, 429)
    assert.ok(res.headers.get('Retry-After'))
    assert.equal(net.count('https://challenges.cloudflare.com/'), 0)
    delete env.CONTACT_LIMITER
    assert.equal((await contact()).status, 503)
    assert.equal(rows(), 0)
  })

  it('validates fields before spending the pre-filter or a Turnstile call', async () => {
    assert.equal((await contact({ email: 'not-an-email' })).status, 400)
    assert.equal(env.CONTACT_LIMITER.calls, 0)
    assert.equal(net.count('https://challenges.cloudflare.com/'), 0)
  })

  it('reproduction P1: rotating IPv6 /64s cannot grow the counter table once the site budget is spent', async () => {
    let accepted = 0
    for (let i = 0; i < 400; i++) {
      const res = await contact({ turnstileToken: `contact-tok-${i}` }, { ip: `2001:db8:abcd:${i.toString(16)}::1` })
      if (res.status === 200) accepted++
    }
    assert.equal(accepted, POLICIES.contact_global_hour.limit)
    // One client row per accepted request, plus the two site-wide rows; rejected clients write nothing.
    assert.equal(rows(), POLICIES.contact_global_hour.limit + 2)
    assert.equal(leads(), POLICIES.contact_global_hour.limit)
    const before = env.DB.queries.filter(q => /INSERT INTO rate_limits/.test(q)).length
    const res = await contact({}, { ip: '203.0.113.200' })
    assert.equal(res.status, 429)
    assert.ok(Number(res.headers.get('Retry-After')) > 0)
    assert.equal(env.DB.queries.filter(q => /INSERT INTO rate_limits/.test(q)).length, before)
  })

  it('the site-wide precheck fails closed when the budget store is unavailable', async () => {
    env.DB.fail = true
    assert.equal((await contact()).status, 503)
  })
})

describe('round 4: /analyze precheck', () => {
  it('writes no per-client row once the daily Groq budget is spent', async () => {
    const window = Math.floor(Date.now() / 1000 / POLICIES.analyze_global_day.windowSec) * POLICIES.analyze_global_day.windowSec
    env.DB.raw.prepare('INSERT INTO rate_limits (key, count, expires_at) VALUES (?, ?, ?)')
      .run(`analyze_global_day:site:${window}`, POLICIES.analyze_global_day.limit, window + 86400)
    const res = await call(req('/analyze', { method: 'POST', body: { jobDescription, turnstileToken: 'tok' } }))
    assert.equal(res.status, 429)
    assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM rate_limits').get().n, 1)
  })

  it('rejects a contact-action token on /analyze', async () => {
    const res = await call(req('/analyze', { method: 'POST', body: { jobDescription, turnstileToken: 'contact-tok' } }))
    assert.equal(res.status, 403)
  })
})

describe('round 4: admin key reservation (L-1)', () => {
  const failRow = () => env.DB.raw.prepare("SELECT count FROM rate_limits WHERE key LIKE 'admin_fail_client:%'").get()?.count ?? 0

  it('reproduction P2: a parallel burst of wrong keys cannot exceed the per-client limit', async () => {
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) =>
      call(req('/admin/session', { headers: { 'x-admin-key': `wrong-key-${i}`.padEnd(40, 'x') } }))))
    const codes = results.map(r => r.status)
    assert.equal(codes.filter(c => c === 401).length, POLICIES.admin_fail_client.limit)
    assert.equal(codes.filter(c => c === 429).length, 40 - POLICIES.admin_fail_client.limit)
  })

  it('a correct key refunds its reservation, so normal use never locks the owner out', async () => {
    for (let i = 0; i < 30; i++) assert.equal((await call(admin('/leads'))).status, 200)
    assert.equal(failRow(), 0)
    assert.equal((await call(req('/leads', { headers: { 'x-admin-key': 'wrong' } }))).status, 401)
    assert.equal(failRow(), 1)
  })

  it('caps attempts site-wide across rotating clients without writing new client rows', async () => {
    const limit = POLICIES.admin_fail_global.limit
    for (let i = 0; i < limit; i++) {
      await call(req('/admin/session', { ip: `2001:db8:feed:${i.toString(16)}::1`, headers: { 'x-admin-key': 'wrong' } }))
    }
    const before = env.DB.raw.prepare('SELECT COUNT(*) AS n FROM rate_limits').get().n
    const res = await call(req('/admin/session', { ip: '203.0.113.77', headers: { 'x-admin-key': 'wrong' } }))
    assert.equal(res.status, 429)
    assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM rate_limits').get().n, before)
  })
})

describe('round 4: client keys and Access sign-in', () => {
  it('treats IPv4-mapped IPv6 as the IPv4 client (P3)', () => {
    assert.equal(limiterKey('::ffff:198.51.100.7'), limiterKey('198.51.100.7'))
    assert.equal(limiterKey('0:0:0:0:0:ffff:198.51.100.7'), 'v4:198.51.100.7')
    assert.notEqual(limiterKey('::ffff:198.51.100.7'), limiterKey('::ffff:203.0.113.9'))
  })

  it('popup sign-in redirects to the fixed signed-in hash only', async () => {
    const issuer = await createAccessIssuer()
    Object.assign(env, { ADMIN_AUTH_MODE: 'access', ACCESS_TEAM_DOMAIN: 'synthetic-team.cloudflareaccess.com', ACCESS_AUD: 'aud', ADMIN_EMAILS: 'owner@example.test' })
    net.restore()
    net = mockFetch({ jwks: () => jsonResponse({ keys: [issuer.jwk] }) })
    const t = Math.floor(Date.now() / 1000)
    const token = await issuer.sign({ iss: 'https://synthetic-team.cloudflareaccess.com', aud: ['aud'], email: 'owner@example.test', exp: t + 300 })
    const popup = await call(req('/admin/login?popup=1&next=https://evil.example', { origin: null, headers: { 'Cf-Access-Jwt-Assertion': token } }))
    assert.equal(popup.status, 302)
    assert.equal(popup.headers.get('Location'), `${ORIGIN}/#admin-signed-in`)
    const other = await call(req('/admin/login?popup=evil', { origin: null, headers: { 'Cf-Access-Jwt-Assertion': token } }))
    assert.equal(other.headers.get('Location'), `${ORIGIN}/#admin`)
  })
})

describe('round 4: daily bounded maintenance', () => {
  const insertExpired = (n, expiresAt) => {
    const ins = env.DB.raw.prepare('INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 1, ?)')
    env.DB.raw.exec('BEGIN')
    for (let i = 0; i < n; i++) ins.run(`k${expiresAt}:${i}`, expiresAt)
    env.DB.raw.exec('COMMIT')
  }

  it('runs the canary only on the former */3 days but prunes every day', async () => {
    const days = []
    for (let d = 1; d <= 31; d++) {
      net.calls.length = 0
      await worker.scheduled({ scheduledTime: Date.UTC(2026, 11, d, 14) }, env, ctx)
      if (net.count('https://api.groq.com/')) days.push(d)
    }
    assert.deepEqual(days, [1, 4, 7, 10, 13, 16, 19, 22, 25, 28, 31])
  })

  it('prunes in bounded batches and stops when nothing is left', async () => {
    const at = Date.UTC(2026, 11, 2, 14)
    insertExpired(PRUNE_BATCH * PRUNE_MAX_BATCHES + 10, 1)
    insertExpired(5, Math.floor(at / 1000) + 3600) // live
    await worker.scheduled({ scheduledTime: at }, env, ctx)
    assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM rate_limits').get().n, 15)
    await worker.scheduled({ scheduledTime: at }, env, ctx)
    assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM rate_limits').get().n, 5)
  })

  it('alerts once (deduplicated) when live counters exceed the growth threshold', async () => {
    const at = Date.UTC(2026, 11, 2, 14)
    insertExpired(COUNTER_ROWS_ALERT + 1, Math.floor(at / 1000) + 3600)
    await worker.scheduled({ scheduledTime: at }, env, ctx)
    await worker.scheduled({ scheduledTime: at }, env, ctx)
    await ctx.flush()
    const alerts = net.calls.filter(c => c.url.startsWith('https://api.resend.com/'))
    assert.equal(alerts.length, 1)
    assert.match(JSON.parse(alerts[0].init.body).subject, /counter table/)
  })
})

describe('round 4: retry information for the site', () => {
  it('exposes Retry-After to the allowed origin on a limited response', async () => {
    env.CONTACT_LIMITER = createLimiter(0)
    const res = await call(req('/contact', { method: 'POST', body: contactBody() }))
    assert.equal(res.status, 429)
    assert.equal(res.headers.get('Access-Control-Expose-Headers'), 'Retry-After')
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN)
  })
})
