/**
 * Portfolio Cloudflare Worker — api.joshuawerlein.com
 *
 * Canonical source: this repository (`portfolio-worker.js` + `worker/`), deployed
 * with the repository's `wrangler.jsonc`. The standalone
 * `portfolio-worker-sync` folder outside this repository is a stale copy of commit
 * 31eddc7 (2026-08-22) and must not be deployed. Release and security notes are kept
 * in the owner's private PO-1 handoff, not in this public repository.
 *
 * Endpoints:
 *   POST  /analyze       — Groq (gpt-oss-120b) job fit analysis (Turnstile + budgets)
 *   POST  /contact       — Contact form → D1 leads table + Resend notification (Turnstile + budgets)
 *   POST  /track         — Analytics event → KV counters (allowlisted, budgeted)
 *   GET   /admin/session — Admin: confirm identity (Access JWT or admin key)
 *   GET   /admin/login   — Access mode: sign-in entry, redirects to ALLOWED_ORIGIN/#admin
 *                          (or /#admin-signed-in with ?popup=1; both targets are fixed)
 *   GET   /leads         — Admin: paginated lead summaries (?limit=1-50&cursor=<id>)
 *   GET   /leads/:id     — Admin: one lead's message and notes
 *   PATCH /leads/:id     — Admin: update status/notes
 *   GET   /analytics     — Admin: analytics summary
 *
 * Request pipeline, cheapest checks first: hostname allowlist → CORS preflight →
 * route/method → admin identity → Content-Type and bounded body read (actual
 * streamed bytes, before parsing) → field validation → Turnstile → per-location
 * pre-filter → authoritative D1 budgets → side effects. Every abuse control fails
 * closed: when a limiter, Turnstile or the budget store is unavailable, nothing is
 * sent or written and the caller gets 503 with Retry-After.
 *
 * Secrets (Cloudflare dashboard → Worker → Settings → Variables; names only):
 *   GROQ_API_KEY, RESEND_API_KEY, TURNSTILE_SECRET_KEY, ALLOWED_ORIGIN
 *   ADMIN_KEY          — shared-key mode only; at least 32 characters or admin is disabled
 *   LIMITER_SALT       — optional; salts the hashed client keys stored in D1
 * Admin identity (optional, recommended):
 *   ADMIN_AUTH_MODE    — "access" (Cloudflare Access), "key" or unset (shared key);
 *                        any other value disables admin (fail closed, catches typos)
 *   ACCESS_TEAM_DOMAIN — e.g. "<team>.cloudflareaccess.com"
 *   ACCESS_AUD         — the Access application's audience tag
 *   ADMIN_EMAILS       — comma-separated allowlist of admin emails
 * Local development only:
 *   ALLOWED_HOSTS      — comma-separated hostnames (default: api.joshuawerlein.com)
 *
 * Bindings: DB (D1), ANALYTICS (KV), ANALYZE_LIMITER, CONTACT_LIMITER and TRACK_LIMITER (Rate Limiting).
 * Schema: migrations/0001_leads.sql (existing table) and migrations/0002_rate_limits.sql.
 *
 * /analyze failure alerting:
 *   On a Groq error response, timeout or unparseable 200, sends a plain-text
 *   Resend email ("[ALERT] Job Fit Checker — ..."), deduped per failure type via
 *   KV (env.ANALYTICS) for 6 hours.
 */

import { verifyAccessJwt, normalizeTeamUrl, parseEmailList } from './worker/access.js'
import {
  HttpError, SECURITY_HEADERS, readJsonBody, clientId, constantTimeEqual,
  consumeBudgets, refundBudgets, pruneBudgets, countBudgetRows, COUNTER_ROWS_ALERT,
} from './worker/security.js'

const MODEL = 'openai/gpt-oss-120b'

const KNOWN_PROJECTS = ['bestby', 'grayzn', 'kilcon', 'lakehenry', 'arkham', 'blair']

const PROFILE = `
Joshua Werlein is a full stack software engineer based in Mondovi, WI, available for remote work immediately. Five production client platforms plus a published native Android app. Four client web platforms have achieved 100 Lighthouse scores in Performance, Accessibility, and SEO; Grayz'n Buffalo is not included in that blanket score claim.

EDUCATION:
- B.S. Software Engineering, Western Governors University (2025)
- A.A.S. IT Software Developer, Chippewa Valley Technical College (2024)

CERTIFICATIONS:
- AWS Certified Cloud Practitioner (2025)
- CompTIA Project+ (2024)

TECHNICAL SKILLS:
Languages: TypeScript, JavaScript, Java, SQL, C#
Web/Serverless: Cloudflare Workers, D1, KV, R2, Astro, React, Node.js, REST APIs, Resend
Android: Room Database, Jetpack Components, ZXing barcode scanning, Biometric auth
Cloud/DevOps: AWS, Cloudflare Pages, GitHub, CI/CD, MySQL
Security: Turnstile CAPTCHA, Rate limiting, Signed cookie sessions, bcrypt, WCAG AA accessibility

PRODUCTION EXPERIENCE:

1. Full Stack Developer (Contract, 2026) — Grayz'n Buffalo Bar & Grill, grayznbuffalo.com
   - Built and maintain an Astro 7 + Cloudflare restaurant operations platform using D1, KV, R2, and REST-style server endpoints
   - Implemented scheduled Facebook Graph ingestion, Workers AI poster extraction, source validation, guarded D1 updates, and cached feed failover

2. Full Stack Developer (Contract, 2026) — Arkham Enterprises (Apex Solar & Construction), arkhamsolar.com
   - React + Framer Motion marketing/lead-gen site, Cloudflare Workers backend, spam-protected multi-step quote forms via Resend

3. Full Stack Developer (Contract, 2025-2026) — Blair Sportsmen's Club, blairsportsmensclub.com
   - Astro + Cloudflare reservation platform: D1-backed availability calendar, durable reservation requests, magic-link admin access, trap-league scoring

4. Full Stack Software Engineer (Contract, 2025) — KIL Construction & Friends of Lake Henry, kilcon.work, friendsoflakehenry.com
   - KIL: R2-backed project media, review moderation, secured admin tooling, Worker-backed business workflows
   - Built and maintain a nonprofit CMS and raffle operations platform using Astro, D1, KV, and R2
   - Friends of Lake Henry: implemented protected admin flows, raffle/prize management, dedicated Facebook Live and winner-photo Workers, evidence-based extraction/review, and production recovery safeguards

5. Android Engineer — Best By Manager (2025), Google Play: com.bestbymanager.app
   - Local-first kiosk inventory app using Room/SQLite, ZXing barcode scanning, Open Food Facts API, and expiration alerts
   - Owner/Admin/Employee access model with PIN sessions, bcrypt, lockout behavior, and biometric-gated owner controls
`

// ── Limits ────────────────────────────────────────────────────────────────────
const BODY_LIMITS = {
  analyze: 32 * 1024, // 6,000 characters of job description, up to 4 bytes each, plus token
  contact: 16 * 1024,
  track: 1024,
  leadPatch: 16 * 1024,
}
const LEADS_PAGE_DEFAULT = 25
const LEADS_PAGE_MAX = 50
const LEAD_STATUSES = ['new', 'contacted', 'interviewing', 'closed', 'archived']
const NOTES_MAX = 4000
const ADMIN_KEY_MIN_LENGTH = 32
const TRACK_EVENTS = new Set(['site_visit', 'resume_view', 'resume_download', 'project_click'])
const DEFAULT_ALLOWED_HOSTS = ['api.joshuawerlein.com']
const ID_PATTERN = /^[1-9]\d{0,15}$/
const TURNSTILE_TIMEOUT_MS = 5000
const TURNSTILE_HOSTNAME = 'joshuawerlein.com'
const TURNSTILE_TOKEN_MAX = 2048
const RESEND_TIMEOUT_MS = 10000
const GROQ_TIMEOUT_MS = 30000
const ALERT_BODY_MAX = 4000
const ANALYSIS_TEXT_MAX = 1000
const ANALYSIS_LIST_MAX = 8

const log = (event, detail = {}) => console.log(JSON.stringify({ event, ...detail }))

// ── HTML escape ───────────────────────────────────────────────────────────────
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

// ── Responses and CORS ────────────────────────────────────────────────────────
function isAdminPath(path) {
  return path === '/admin/session' || path === '/admin/login' || path === '/analytics' || path === '/leads' || path.startsWith('/leads/')
}

function corsHeaders(origin, allowedOrigin, path) {
  // Never fall back to * — require the explicit ALLOWED_ORIGIN secret.
  const headers = { 'Vary': 'Origin' }
  if (!allowedOrigin || origin !== allowedOrigin) return headers
  headers['Access-Control-Allow-Origin'] = origin
  headers['Access-Control-Allow-Methods'] = 'GET, POST, PATCH, OPTIONS'
  // X-Requested-With makes Cloudflare Access answer an expired session with 401, not a login redirect.
  headers['Access-Control-Allow-Headers'] = 'Content-Type, x-admin-key, X-Requested-With'
  headers['Access-Control-Max-Age'] = '86400'
  // Lets the site read Retry-After on 429/503 and tell visitors when to try again.
  headers['Access-Control-Expose-Headers'] = 'Retry-After'
  // Admin calls send the Cloudflare Access cookie (same site, credentials: include).
  if (isAdminPath(path)) headers['Access-Control-Allow-Credentials'] = 'true'
  return headers
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...SECURITY_HEADERS, ...extra } })
}

function withCors(response, cors) {
  const headers = new Headers(response.headers)
  Object.entries(cors).forEach(([k, v]) => headers.set(k, v))
  return new Response(response.body, { status: response.status, headers })
}

const unavailable = (control, retryAfter = 60) => {
  log('control_unavailable', { control })
  return new HttpError(503, 'Service temporarily unavailable. Please try again shortly.', { 'Retry-After': String(retryAfter) })
}

const tooMany = (message, retryAfter = 60) =>
  new HttpError(429, message, { 'Retry-After': String(Math.max(1, Math.min(86400, Math.ceil(retryAfter) || 60))) })

function allowedHosts(env) {
  const list = String(env.ALLOWED_HOSTS || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean)
  return new Set(list.length ? list : DEFAULT_ALLOWED_HOSTS)
}

/** Runs authoritative budgets and converts the outcome to HttpErrors (fail closed). */
async function enforceBudgets(env, entries, control, message, precheck = []) {
  let result
  try {
    result = await consumeBudgets(env, entries, Date.now(), { precheck })
  } catch (err) {
    console.error(`Budget store error (${control}):`, err?.message || err)
    throw unavailable(control)
  }
  if (!result.ok) throw tooMany(message, result.retryAfter)
}

/** Per-location Rate Limiting binding pre-filter. Missing or failing binding fails closed. */
async function preFilter(limiter, key, control, message) {
  if (!limiter || typeof limiter.limit !== 'function') throw unavailable(control)
  let outcome
  try {
    outcome = await limiter.limit({ key })
  } catch (err) {
    console.error(`Rate limiter error (${control}):`, err?.message || err)
    throw unavailable(control)
  }
  if (!outcome?.success) throw tooMany(message)
}

/**
 * Verifies a Turnstile token for one action. Returns null when valid, or a 403
 * response. Throws a 503 HttpError when Turnstile is unconfigured or unreachable
 * (fail closed). `success` alone accepts tokens minted for any site sharing the
 * widget, so the hostname and the action are pinned as well.
 */
async function verifyTurnstile(env, token, ip, action) {
  if (typeof token !== 'string' || !token || token.length > TURNSTILE_TOKEN_MAX) {
    return json({ error: 'Verification required' }, 403)
  }
  if (!env.TURNSTILE_SECRET_KEY) throw unavailable('turnstile_config')
  let data
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
    })
    data = await res.json()
  } catch (err) {
    console.error('Turnstile unavailable:', err?.message || err)
    throw unavailable('turnstile')
  }
  if (!data?.success || data.hostname !== TURNSTILE_HOSTNAME || data.action !== action) {
    log('turnstile_rejected', { expected: action, codes: data?.['error-codes'], hostname: data?.hostname, action: data?.action })
    return json({ error: 'Verification failed' }, 403)
  }
  return null
}

async function kvIncrement(env, key) {
  try {
    const current = await env.ANALYTICS.get(key)
    await env.ANALYTICS.put(key, String((parseInt(current) || 0) + 1))
  } catch { /* non-critical */ }
}

// ── Admin identity ────────────────────────────────────────────────────────────
/**
 * Returns { actor } for an authorized admin or throws HttpError.
 * Access mode: per-user identity from a verified Cloudflare Access JWT; the shared
 * key is ignored. Key mode: constant-time shared-key check with a fail-closed,
 * per-client lockout after repeated wrong keys.
 */
/** "key" (also when unset), "access", or "invalid" for any other configured value. */
function adminMode(env) {
  const raw = env.ADMIN_AUTH_MODE
  if (raw === undefined || raw === null || raw === '' || raw === 'key') return 'key'
  if (raw === 'access') return 'access'
  return 'invalid'
}

async function requireAdmin(request, env) {
  const mode = adminMode(env)
  if (mode === 'invalid') {
    log('admin_misconfigured', { mode: 'invalid' })
    throw new HttpError(503, 'Admin access is not configured')
  }
  if (mode === 'access') {
    const teamUrl = normalizeTeamUrl(env.ACCESS_TEAM_DOMAIN)
    const audience = String(env.ACCESS_AUD || '').trim()
    const allowedEmails = parseEmailList(env.ADMIN_EMAILS)
    if (!teamUrl || !audience || allowedEmails.size === 0) {
      log('admin_misconfigured', { mode: 'access' })
      throw new HttpError(503, 'Admin access is not configured')
    }
    let result
    try {
      result = await verifyAccessJwt(request.headers.get('Cf-Access-Jwt-Assertion'), { teamUrl, audience, allowedEmails })
    } catch (err) {
      console.error('Access JWKS unavailable:', err?.message || err)
      throw unavailable('access_jwks')
    }
    if (!result.ok) {
      log('admin_denied', { mode: 'access', reason: result.reason })
      // A valid Access identity that is not in ADMIN_EMAILS is not a session problem:
      // 403 lets the panel say so instead of looping through sign-in.
      if (result.reason === 'email') throw new HttpError(403, 'This account is not authorized for admin')
      throw new HttpError(401, 'Unauthorized')
    }
    return { actor: `access:${result.email}`, mode: 'access' }
  }

  const expected = typeof env.ADMIN_KEY === 'string' ? env.ADMIN_KEY : ''
  if (expected.length < ADMIN_KEY_MIN_LENGTH) {
    log('admin_misconfigured', { mode: 'key' })
    throw new HttpError(503, 'Admin access is not configured')
  }
  const provided = request.headers.get('x-admin-key')
  if (!provided) throw new HttpError(401, 'Unauthorized')
  if (provided.length > 512) throw new HttpError(401, 'Unauthorized')

  // Reserve an attempt atomically before comparing (review L-1): parallel bursts
  // cannot exceed the limit. A correct key refunds the reservation; a wrong key
  // keeps it as the failure count. Fails closed when the store is unavailable.
  const client = await clientId(request, env)
  const attempt = [['admin_fail_client', client], ['admin_fail_global', 'site']]
  const nowMs = Date.now()
  let reserved
  try {
    reserved = await consumeBudgets(env, attempt, nowMs, { precheck: [['admin_fail_global', 'site']] })
  } catch (err) {
    console.error('Budget store error (admin):', err?.message || err)
    throw unavailable('admin_lockout')
  }
  if (!reserved.ok) throw tooMany('Too many attempts. Please wait and try again.', reserved.retryAfter)

  if (await constantTimeEqual(provided, expected)) {
    try {
      await refundBudgets(env, attempt, nowMs)
    } catch (err) {
      console.error('Budget store error (admin refund):', err?.message || err)
    }
    return { actor: 'shared-key', mode: 'key' }
  }
  log('admin_denied', { mode: 'key' })
  throw new HttpError(401, 'Unauthorized')
}

// ── Failure alerting (KV-deduped, Resend, non-blocking) ─────────────────────
const ALERT_DEDUP_TTL = 21600 // 6 hours — well above KV's 60s minimum, do not lower

async function shouldAlert(env, dedupKey) {
  try {
    const existing = await env.ANALYTICS.get(dedupKey)
    if (existing) return false
    await env.ANALYTICS.put(dedupKey, '1', { expirationTtl: ALERT_DEDUP_TTL })
    return true
  } catch {
    // Dedup check itself failed — alert anyway. A silently-skipped alert
    // due to a KV hiccup is worse than an occasional duplicate email.
    return true
  }
}

function sendAlert(env, ctx, subject, bodyText) {
  if (!env.RESEND_API_KEY) return
  ctx.waitUntil((async () => {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: 'portfolio@joshuawerlein.com',
          to: 'jjwerlein@gmail.com',
          subject,
          text: bodyText.slice(0, ALERT_BODY_MAX * 2),
        }),
        signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
      })
      if (!res.ok) console.error(`Alert email failed [${res.status}]`)
    } catch (err) {
      console.error('Alert email threw:', err?.message || err)
    }
  })())
}

// ── Input validation ──────────────────────────────────────────────────────────
const optionalString = v => v === undefined || v === null || typeof v === 'string'

/**
 * True when `s` holds C0/C1-style control characters (or Unicode line separators).
 * Single-line fields end up in the notification subject line, so CR/LF there could
 * make the mail provider reject the message. Multi-line fields may keep tab/LF/CR.
 */
function hasControlChars(s, multiline = false) {
  if (typeof s !== 'string') return false
  for (const ch of s) {
    const c = ch.codePointAt(0)
    if (multiline && (c === 9 || c === 10 || c === 13)) continue
    if (c < 32 || c === 127 || (c >= 0x80 && c <= 0x9f) || (!multiline && (c === 0x2028 || c === 0x2029))) return true
  }
  return false
}

function validateContact({ name, email, subject, message }) {
  if (![name, email, subject, message].every(optionalString)) return 'Invalid request'
  if (hasControlChars(name) || hasControlChars(email) || hasControlChars(subject) || hasControlChars(message, true)) {
    return 'Invalid characters'
  }
  const n = name?.trim()
  const e = email?.trim()
  const s = subject?.trim()
  const m = message?.trim()
  if (!n)              return 'Name is required'
  if (n.length > 100)  return 'Name too long'
  if (!e)              return 'Email is required'
  if (e.length > 254)  return 'Email too long'
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return 'Invalid email'
  if (s && s.length > 200) return 'Subject too long'
  if (!m)              return 'Message is required'
  if (m.length > 2000) return 'Message too long (max 2000 chars)'
  return null
}

/**
 * Model output is untrusted (the job description is attacker-controlled prompt
 * input). Return only the expected fields, typed and size-bounded, or null.
 */
function normalizeAnalysis(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null
  const text = v => (typeof v === 'string' && v.trim() ? v.trim().slice(0, ANALYSIS_TEXT_MAX) : null)
  const list = v => (Array.isArray(v)
    ? v.filter(x => typeof x === 'string' && x.trim()).slice(0, ANALYSIS_LIST_MAX).map(x => x.trim().slice(0, ANALYSIS_TEXT_MAX))
    : null)
  const score = typeof r.score === 'number' && Number.isFinite(r.score) ? Math.round(Math.min(100, Math.max(0, r.score))) : null
  const out = { score, summary: text(r.summary), strengths: list(r.strengths), gaps: list(r.gaps), recommendation: text(r.recommendation) }
  return Object.values(out).some(v => v === null) ? null : out
}

// ── Route handlers ────────────────────────────────────────────────────────────
async function handleAnalyze(request, env, ctx) {
  const { jobDescription, turnstileToken } = await readJsonBody(request, BODY_LIMITS.analyze)

  if (typeof jobDescription !== 'string' || jobDescription.trim().length < 50) {
    return json({ error: 'Job description too short' }, 400)
  }
  if (jobDescription.length > 6000) {
    return json({ error: 'Job description too long' }, 400)
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown'

  // Verify Turnstile before the limiter check and before the Groq call —
  // a failed challenge shouldn't consume rate-limit budget or Groq quota.
  const challenge = await verifyTurnstile(env, turnstileToken, ip, 'job_fit')
  if (challenge) return challenge

  const tooManyAnalyze = 'Too many requests. Please wait a minute and try again.'
  await preFilter(env.ANALYZE_LIMITER, ip, 'analyze_limiter', tooManyAnalyze)
  const client = await clientId(request, env)
  await enforceBudgets(env, [['analyze_client', client], ['analyze_global_day', 'site']], 'analyze_budget', tooManyAnalyze,
    [['analyze_global_day', 'site']])

  const prompt = `You are analyzing job fit for a specific candidate. Return ONLY valid JSON, no markdown, no backticks.

CANDIDATE PROFILE:
${PROFILE}

JOB DESCRIPTION:
${jobDescription}

Return a JSON object with exactly these fields:
{
  "score": <integer 0-100>,
  "summary": "<one sentence overall assessment>",
  "strengths": ["<strength 1>", "<strength 2>", "<strength 3>"],
  "gaps": ["<gap 1>", "<gap 2>"],
  "recommendation": "<2-3 sentence recommendation for the hiring manager>"
}`

  let groqRes
  try {
    groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.GROQ_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: 'You are a job fit analyzer. Always respond with valid JSON only — no markdown, no backticks, no explanation.' },
          { role: 'user', content: prompt },
        ],
        temperature: 0.3,
        max_completion_tokens: 3000,
        reasoning_effort: 'low',
        include_reasoning: false,
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'job_fit_analysis',
            strict: true,
            schema: {
              type: 'object',
              properties: {
                score: { type: 'integer' },
                summary: { type: 'string' },
                strengths: { type: 'array', items: { type: 'string' } },
                gaps: { type: 'array', items: { type: 'string' } },
                recommendation: { type: 'string' },
              },
              required: ['score', 'summary', 'strengths', 'gaps', 'recommendation'],
              additionalProperties: false,
            },
          },
        },
      }),
      signal: AbortSignal.timeout(GROQ_TIMEOUT_MS),
    })
  } catch (err) {
    console.error('Groq request failed:', err?.name || err)
    if (await shouldAlert(env, 'alert:jobfit')) {
      sendAlert(env, ctx, '[ALERT] Job Fit Checker — Groq unreachable',
        `Job Fit Checker /analyze could not reach Groq (${err?.name || 'error'}).\n\n` +
        `Model: ${MODEL}\nTime (UTC): ${new Date().toISOString()}\n`)
    }
    return json({ error: 'AI service error', status: 504 }, 504)
  }

  if (!groqRes.ok) {
    const errText = (await groqRes.text()).slice(0, ALERT_BODY_MAX)
    let errCode = null
    try { errCode = JSON.parse(errText)?.error?.code } catch { /* body wasn't JSON */ }
    console.error(`Groq ${groqRes.status} [${errCode ?? 'unknown'}]`)

    if (await shouldAlert(env, 'alert:jobfit')) {
      sendAlert(
        env, ctx,
        `[ALERT] Job Fit Checker — Groq ${groqRes.status}`,
        `Job Fit Checker /analyze failed.\n\n` +
        `Status: ${groqRes.status}\n` +
        `Groq error code: ${errCode ?? 'unknown'}\n` +
        `Model: ${MODEL}\n` +
        `Time (UTC): ${new Date().toISOString()}\n\n` +
        `Raw response body:\n${errText}`
      )
    }

    // Do not relay the upstream status: a Groq 401/400 would otherwise reach the
    // visitor as an auth or validation error. Upstream throttling becomes a 503.
    if (groqRes.status === 429) {
      return json({ error: 'AI service busy' }, 503, { 'Retry-After': '60' })
    }
    return json({ error: 'AI service error' }, 502)
  }

  const groqData     = await groqRes.json()
  const finishReason = groqData?.choices?.[0]?.finish_reason
  const rawText      = groqData?.choices?.[0]?.message?.content || ''
  const jsonMatch    = rawText.match(/\{[\s\S]*\}/)
  const cleaned      = jsonMatch ? jsonMatch[0] : rawText

  let result = null
  try {
    result = normalizeAnalysis(JSON.parse(cleaned))
  } catch { /* handled below */ }
  if (!result) {
    console.error(`Groq parse error [finish_reason=${finishReason ?? 'unknown'}]`)

    if (await shouldAlert(env, 'alert:jobfit-parse')) {
      sendAlert(
        env, ctx,
        `[ALERT] Job Fit Checker — parse failure`,
        `Job Fit Checker /analyze got a 200 from Groq but the response body wasn't parseable JSON in the expected shape.\n\n` +
        `finish_reason: ${finishReason ?? 'unknown'}` +
        (finishReason === 'length' ? ' (likely a token-budget truncation, not malformed output)' : '') + `\n` +
        `Model: ${MODEL}\n` +
        `Time (UTC): ${new Date().toISOString()}\n\n` +
        `Raw content:\n${rawText.slice(0, ALERT_BODY_MAX)}`
      )
    }

    return json({ error: 'Failed to parse AI response' }, 500)
  }

  await kvIncrement(env, 'analyze_count')
  return json(result)
}

async function handleContact(request, env) {
  const { name, email, subject, message, turnstileToken } = await readJsonBody(request, BODY_LIMITS.contact)

  const validationError = validateContact({ name, email, subject, message })
  if (validationError) return json({ error: validationError }, 400)

  // Review M-1: the per-location pre-filter bounds Turnstile verification calls per
  // IP, Turnstile makes each accepted request cost a solved challenge, and the
  // site-wide precheck stops all D1 writes once a site-wide budget is exhausted.
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown'
  const tooManyContact = 'Too many requests. Please wait a few minutes.'
  await preFilter(env.CONTACT_LIMITER, ip, 'contact_limiter', tooManyContact)
  const challenge = await verifyTurnstile(env, turnstileToken, ip, 'contact')
  if (challenge) return challenge

  // Authoritative budgets: per client first, then site-wide (protects the mail quota).
  const client = await clientId(request, env)
  const siteBudgets = [['contact_global_hour', 'site'], ['contact_global_day', 'site']]
  await enforceBudgets(env, [['contact_client', client], ...siteBudgets], 'contact_budget', tooManyContact, siteBudgets)

  await env.DB.prepare(
    `INSERT INTO leads (name, email, subject, message, status, notes)
     VALUES (?, ?, ?, ?, 'new', '')`
  ).bind(
    name.trim(),
    email.trim().toLowerCase(),
    subject?.trim() || '',
    message.trim()
  ).run()

  await kvIncrement(env, 'contact_submissions')

  // Send email via Resend (HTML-escaped user content). Lead is already saved.
  if (!env.RESEND_API_KEY) {
    log('contact_email_skipped', { reason: 'no_resend_key' })
    return json({ success: true })
  }
  try {
    const safeName    = escapeHtml(name.trim())
    const safeEmail   = escapeHtml(email.trim())
    const safeSubject = escapeHtml(subject?.trim() || '(none)')
    const safeMessage = escapeHtml(message.trim()).replace(/\n/g, '<br>')

    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: 'portfolio@joshuawerlein.com',
        to: 'jjwerlein@gmail.com',
        subject: `Portfolio contact: ${subject?.trim() || 'New message'} from ${name.trim()}`,
        text: `New contact from joshuawerlein.com\n\nName: ${name.trim()}\nEmail: ${email.trim()}\nSubject: ${subject?.trim() || '(none)'}\n\nMessage:\n${message.trim()}`,
        html: `
          <div style="font-family:sans-serif;max-width:600px;margin:0 auto;">
            <h2 style="color:#00e5ff;border-bottom:2px solid #00e5ff;padding-bottom:8px;">
              New Portfolio Contact
            </h2>
            <table style="width:100%;border-collapse:collapse;">
              <tr>
                <td style="padding:8px 0;color:#888;width:80px;"><strong>Name</strong></td>
                <td style="padding:8px 0;">${safeName}</td>
              </tr>
              <tr>
                <td style="padding:8px 0;color:#888;"><strong>Email</strong></td>
                <td style="padding:8px 0;"><a href="mailto:${safeEmail}">${safeEmail}</a></td>
              </tr>
              <tr>
                <td style="padding:8px 0;color:#888;"><strong>Subject</strong></td>
                <td style="padding:8px 0;">${safeSubject}</td>
              </tr>
            </table>
            <div style="margin-top:24px;padding:16px;background:#f5f5f5;border-radius:8px;border-left:4px solid #00e5ff;">
              <strong style="color:#888;">Message:</strong>
              <p style="margin:8px 0 0;">${safeMessage}</p>
            </div>
            <p style="margin-top:24px;color:#aaa;font-size:12px;">
              Sent from joshuawerlein.com
            </p>
          </div>
        `,
      }),
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
    })
    if (!res.ok) console.error(`Resend error [${res.status}]`)
  } catch (emailErr) {
    console.error('Resend error:', emailErr?.name || emailErr)
    // Lead already saved — don't fail the request
  }

  return json({ success: true })
}

async function handleTrack(request, env) {
  const { event, project } = await readJsonBody(request, BODY_LIMITS.track)
  if (typeof event !== 'string' || !TRACK_EVENTS.has(event)) return json({ error: 'Invalid event' }, 400)
  if (event === 'project_click' && !KNOWN_PROJECTS.includes(project)) return json({ error: 'Invalid project' }, 400)

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown'
  await preFilter(env.TRACK_LIMITER, ip, 'track_limiter', 'Too many requests.')
  await enforceBudgets(env, [['track_global_day', 'site']], 'track_budget', 'Analytics budget reached.')

  const key = event === 'site_visit' ? 'site_visits'
    : event === 'resume_view' ? 'resume_views'
      : event === 'resume_download' ? 'resume_downloads'
        : `project_click_${project}`
  await kvIncrement(env, key)
  return json({ ok: true })
}

function parseLeadId(raw) {
  if (!ID_PATTERN.test(raw)) return null
  const id = Number(raw)
  return Number.isSafeInteger(id) ? id : null
}

async function handleLeadList(url, env) {
  const limitRaw = url.searchParams.get('limit')
  const cursorRaw = url.searchParams.get('cursor')
  let limit = LEADS_PAGE_DEFAULT
  if (limitRaw !== null) {
    if (!/^\d{1,3}$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > LEADS_PAGE_MAX) {
      return json({ error: `limit must be 1-${LEADS_PAGE_MAX}` }, 400)
    }
    limit = Number(limitRaw)
  }
  let cursor = null
  if (cursorRaw !== null) {
    cursor = parseLeadId(cursorRaw)
    if (cursor === null) return json({ error: 'Invalid cursor' }, 400)
  }

  // Keyset pagination on the primary key; summary columns only (no message/notes).
  const { results } = await env.DB.prepare(
    `SELECT id, name, email, subject, status, created_at
       FROM leads
      WHERE (?1 IS NULL OR id < ?1)
      ORDER BY id DESC
      LIMIT ?2`
  ).bind(cursor, limit + 1).all()

  const page = results.slice(0, limit)
  const nextCursor = results.length > limit ? String(page[page.length - 1].id) : null
  return json({ leads: page, next_cursor: nextCursor })
}

async function handleLeadDetail(id, env) {
  const lead = await env.DB.prepare(
    `SELECT id, name, email, subject, message, status, notes, created_at
       FROM leads WHERE id = ?1`
  ).bind(id).first()
  if (!lead) return json({ error: 'Not found' }, 404)
  return json({ lead })
}

async function handleLeadPatch(request, id, env, actor) {
  const body = await readJsonBody(request, BODY_LIMITS.leadPatch)
  const updates = []
  const values = []

  if (body.status !== undefined) {
    if (!LEAD_STATUSES.includes(body.status)) return json({ error: 'Invalid status' }, 400)
    updates.push('status = ?'); values.push(body.status)
  }
  if (body.notes !== undefined) {
    if (typeof body.notes !== 'string' || body.notes.length > NOTES_MAX) {
      return json({ error: `Notes must be text up to ${NOTES_MAX} characters` }, 400)
    }
    updates.push('notes = ?'); values.push(body.notes)
  }
  if (updates.length === 0) return json({ error: 'Nothing to update' }, 400)

  values.push(id)
  const result = await env.DB.prepare(`UPDATE leads SET ${updates.join(', ')} WHERE id = ?`).bind(...values).run()
  if (!result?.meta?.changes) return json({ error: 'Not found' }, 404)

  log('admin_lead_update', { actor, id, fields: updates.map(u => u.split(' ')[0]) })
  return json({ success: true })
}

async function handleAnalytics(env) {
  const [resumeDownloads, contactSubmissions, analyzeCount, siteVisits, resumeViews] = await Promise.all([
    env.ANALYTICS.get('resume_downloads'),
    env.ANALYTICS.get('contact_submissions'),
    env.ANALYTICS.get('analyze_count'),
    env.ANALYTICS.get('site_visits'),
    env.ANALYTICS.get('resume_views'),
  ])

  const clickCounts = await Promise.all(
    KNOWN_PROJECTS.map(id => env.ANALYTICS.get(`project_click_${id}`))
  )

  const labels = {
    bestby:    'Best By Manager',
    grayzn:    'Grayz’n Buffalo',
    kilcon:    'KIL Construction',
    lakehenry: 'Friends of Lake Henry',
    arkham:    'Arkham Enterprises',
    blair:     'Blair Sportsmen\'s Club',
  }
  const projectClicks = {}
  KNOWN_PROJECTS.forEach((id, i) => {
    projectClicks[labels[id]] = parseInt(clickCounts[i]) || 0
  })

  return json({
    site_visits:          parseInt(siteVisits)         || 0,
    resume_views:         parseInt(resumeViews)        || 0,
    resume_downloads:     parseInt(resumeDownloads)    || 0,
    contact_submissions:  parseInt(contactSubmissions) || 0,
    analyze_count:        parseInt(analyzeCount)       || 0,
    total_project_clicks: Object.values(projectClicks).reduce((a, b) => a + b, 0),
    project_clicks:       projectClicks,
  })
}

/**
 * After Access has authenticated the top-level navigation (and requireAdmin has
 * verified its JWT), send the browser back to the configured site only. The
 * target is never taken from the request, so this cannot be an open redirect.
 */
function adminLoginRedirect(env, popup) {
  let origin
  try {
    origin = new URL(String(env.ALLOWED_ORIGIN || ''))
  } catch {
    throw new HttpError(503, 'Admin access is not configured')
  }
  if (origin.protocol !== 'https:' || origin.origin !== env.ALLOWED_ORIGIN) {
    throw new HttpError(503, 'Admin access is not configured')
  }
  // Popup sign-in lands on a fixed hash that tells the opener tab to re-check the
  // session, so in-memory unsaved notes survive (review L-2). Both targets are fixed.
  const target = popup ? `${origin.origin}/#admin-signed-in` : `${origin.origin}/#admin`
  return new Response(null, { status: 302, headers: { ...SECURITY_HEADERS, Location: target } })
}

async function route(request, env, ctx, url) {
  const path = url.pathname
  const method = request.method

  if (path === '/analyze' && method === 'POST') return handleAnalyze(request, env, ctx)
  if (path === '/contact' && method === 'POST') return handleContact(request, env)
  if (path === '/track' && method === 'POST') return handleTrack(request, env)

  if (isAdminPath(path)) {
    const leadMatch = path.match(/^\/leads\/([^/]+)$/)
    const known = ((path === '/admin/session' || path === '/admin/login') && method === 'GET')
      || (path === '/analytics' && method === 'GET')
      || (path === '/leads' && method === 'GET')
      || (leadMatch && (method === 'GET' || method === 'PATCH'))
    if (!known) return json({ error: 'Not found' }, 404)
    // The interactive sign-in entry exists only in Access mode.
    if (path === '/admin/login' && adminMode(env) !== 'access') return json({ error: 'Not found' }, 404)

    const { actor, mode } = await requireAdmin(request, env)

    if (path === '/admin/session') return json({ ok: true, mode })
    if (path === '/admin/login') return adminLoginRedirect(env, url.searchParams.get('popup') === '1')
    if (path === '/analytics') return handleAnalytics(env)
    if (path === '/leads') return handleLeadList(url, env)

    const id = parseLeadId(leadMatch[1])
    if (id === null) return json({ error: 'Not found' }, 404)
    if (method === 'GET') return handleLeadDetail(id, env)
    return handleLeadPatch(request, id, env, actor)
  }

  return json({ error: 'Not found' }, 404)
}

// ── Main handler ──────────────────────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)

    // Only the intended custom domain reaches the API (workers.dev and previews are also disabled).
    if (!allowedHosts(env).has(url.hostname.toLowerCase())) {
      return json({ error: 'Not found' }, 404)
    }

    const origin = request.headers.get('Origin') || ''
    const cors   = corsHeaders(origin, env.ALLOWED_ORIGIN, url.pathname)

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...cors, 'Cache-Control': 'no-store' } })
    }

    try {
      return withCors(await route(request, env, ctx, url), cors)
    } catch (err) {
      if (err instanceof HttpError) {
        return withCors(json({ error: err.message }, err.status, err.headers), cors)
      }
      console.error('Worker error:', err?.message || err)
      return withCors(json({ error: 'Internal server error' }, 500), cors)
    }
  },

  // ── Scheduled jobs ──────────────────────────────────────────────────────
  // Trigger: wrangler.jsonc `triggers.crons` ("0 14 * * *", daily). One trigger
  // only, so no extra account-wide cron slot is needed.
  // 1. Canary (days 1, 4, 7, … of the month, the previous "*/3" schedule): minimal
  //    Groq ping to catch a broken /analyze even when no visitor has triggered it.
  //    Alerts through the same Resend/KV path as live traffic, under its own dedup
  //    key so it can't mask or be masked by a live failure.
  // 2. Daily, bounded prune of expired abuse-budget counters, then a bounded row
  //    count that alerts if the table keeps growing anyway.
  async scheduled(event, env, ctx) {
    const when = new Date(Number(event?.scheduledTime) || Date.now())
    const tasks = [maintainBudgets(env, ctx, when.getTime())]
    if (isCanaryDay(when)) tasks.push(runCanary(env, ctx))
    const results = await Promise.allSettled(tasks)
    if (results[0].status === 'rejected') console.error('Budget prune error:', results[0].reason?.message || results[0].reason)
    if (results[1]?.status === 'rejected') console.error('Canary error:', results[1].reason?.message || results[1].reason)
  },
}

/** Matches the former cron day-of-month field "*\/3" (1, 4, 7, …, 31), in UTC. */
export function isCanaryDay(date) {
  return (date.getUTCDate() - 1) % 3 === 0
}

async function maintainBudgets(env, ctx, nowMs) {
  const { deleted, batches } = await pruneBudgets(env, nowMs)
  const rows = await countBudgetRows(env)
  log('budget_prune', { deleted, batches, rows_capped: rows })
  if (rows > COUNTER_ROWS_ALERT && await shouldAlert(env, 'alert:rate-limits-growth')) {
    sendAlert(env, ctx, '[ALERT] Portfolio API — abuse counter table is growing',
      `The daily prune left more than ${COUNTER_ROWS_ALERT} rows in rate_limits ` +
      `(deleted ${deleted} in ${batches} batch(es)). This suggests sustained abuse or a budget change.\n\n` +
      `Time (UTC): ${new Date(nowMs).toISOString()}\n`)
  }
}

async function runCanary(env, ctx) {
  let groqRes
  let failure
  try {
    groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.GROQ_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'user', content: 'ping' }],
        max_completion_tokens: 5,
      }),
      signal: AbortSignal.timeout(GROQ_TIMEOUT_MS),
    })
    if (groqRes.ok) return
  } catch (err) {
    failure = err?.name || 'error'
  }

  const status = groqRes ? groqRes.status : 'unreachable'
  const errText = groqRes ? (await groqRes.text()).slice(0, ALERT_BODY_MAX) : `(${failure})`
  let errCode = null
  try { errCode = JSON.parse(errText)?.error?.code } catch { /* body wasn't JSON */ }
  console.error(`Canary: Groq ${status} [${errCode ?? 'unknown'}]`)

  if (await shouldAlert(env, 'alert:jobfit-canary')) {
    sendAlert(
      env, ctx,
      `[ALERT] Job Fit Checker canary — Groq ${status}`,
      `Scheduled canary ping to Groq failed.\n\n` +
      `Status: ${status}\n` +
      `Groq error code: ${errCode ?? 'unknown'}\n` +
      `Model: ${MODEL}\n` +
      `Time (UTC): ${new Date().toISOString()}\n\n` +
      `Raw response body:\n${errText}`
    )
  }
}
