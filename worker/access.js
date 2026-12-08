// Cloudflare Access JWT verification for per-user admin identity (PO-1).
//
// Access authenticates the person at the edge and forwards a signed JWT in the
// Cf-Access-Jwt-Assertion header. The Worker must still verify it, because a
// request that bypasses the Access application (for example, a route or hostname
// that Access does not cover) would otherwise carry no proof at all.
// Checks: RS256 signature against the team JWKS, issuer, audience tag, expiry,
// not-before, and that the email is in the ADMIN_EMAILS allowlist.

const CLOCK_SKEW_SEC = 30
const JWKS_TTL_MS = 10 * 60 * 1000
const JWKS_MIN_REFRESH_MS = 60 * 1000
const JWKS_TIMEOUT_MS = 5000
const MAX_TOKEN_LENGTH = 8192
const MAX_KEYS = 10

const jwksCache = new Map() // teamUrl -> { keys: Map<kid, CryptoKey>, fetchedAt }

/** Test hook: forget cached signing keys. */
export function resetJwksCache() {
  jwksCache.clear()
}

/** Accepts "team.cloudflareaccess.com" or "https://team.cloudflareaccess.com". Returns null when invalid. */
export function normalizeTeamUrl(value) {
  const raw = String(value || '').trim().toLowerCase().replace(/\/+$/, '')
  const url = raw.startsWith('https://') ? raw : `https://${raw}`
  return /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(url) ? url : null
}

export function parseEmailList(value) {
  return new Set(String(value || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean))
}

function b64urlToBytes(part) {
  if (!/^[A-Za-z0-9_-]*$/.test(part)) throw new Error('bad base64url')
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function decodeJsonPart(part) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b64urlToBytes(part)))
}

async function loadKeys(teamUrl, forceRefresh) {
  const cached = jwksCache.get(teamUrl)
  const now = Date.now()
  if (cached && !forceRefresh && now - cached.fetchedAt < JWKS_TTL_MS) return cached.keys
  if (cached && forceRefresh && now - cached.fetchedAt < JWKS_MIN_REFRESH_MS) return cached.keys

  const res = await fetch(`${teamUrl}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(JWKS_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`JWKS ${res.status}`)
  const data = await res.json()
  const keys = new Map()
  for (const jwk of (Array.isArray(data?.keys) ? data.keys : []).slice(0, MAX_KEYS)) {
    if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string') continue
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    )
    keys.set(jwk.kid, key)
  }
  jwksCache.set(teamUrl, { keys, fetchedAt: now })
  return keys
}

/**
 * Verifies an Access JWT. Returns {ok:true, email} or {ok:false, reason}.
 * Throws only when the signing keys cannot be fetched (callers fail closed).
 */
export async function verifyAccessJwt(token, { teamUrl, audience, allowedEmails, nowMs = Date.now() }) {
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH) return { ok: false, reason: 'missing' }
  const parts = token.split('.')
  if (parts.length !== 3) return { ok: false, reason: 'malformed' }

  let header, claims, signature
  try {
    header = decodeJsonPart(parts[0])
    claims = decodeJsonPart(parts[1])
    signature = b64urlToBytes(parts[2])
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (header?.alg !== 'RS256' || typeof header.kid !== 'string') return { ok: false, reason: 'alg' }

  let keys = await loadKeys(teamUrl, false)
  let key = keys.get(header.kid)
  if (!key) {
    keys = await loadKeys(teamUrl, true) // key rotation
    key = keys.get(header.kid)
  }
  if (!key) return { ok: false, reason: 'kid' }

  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signed)
  if (!valid) return { ok: false, reason: 'signature' }

  const now = Math.floor(nowMs / 1000)
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (claims.iss !== teamUrl) return { ok: false, reason: 'iss' }
  if (!aud.includes(audience)) return { ok: false, reason: 'aud' }
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SEC <= now) return { ok: false, reason: 'exp' }
  if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_SEC > now) return { ok: false, reason: 'nbf' }

  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : ''
  if (!email || !allowedEmails.has(email)) return { ok: false, reason: 'email' }
  return { ok: true, email }
}
