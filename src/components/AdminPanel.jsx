import { useState, useEffect, useRef, useCallback, useSyncExternalStore } from 'react'
import { createLeadEditor } from '../lib/leadEditor'
 
const STATUS_OPTIONS = ['new', 'contacted', 'interviewing', 'closed', 'archived']
const STATUS_COLORS = {
  new:          { bg: 'rgba(0,229,255,0.1)',   text: 'var(--accent)',  border: 'rgba(0,229,255,0.2)' },
  contacted:    { bg: 'rgba(0,255,136,0.1)',   text: 'var(--green)',   border: 'rgba(0,255,136,0.2)' },
  interviewing: { bg: 'rgba(255,200,0,0.1)',   text: '#ffc800',        border: 'rgba(255,200,0,0.2)' },
  closed:       { bg: 'rgba(255,107,53,0.1)',  text: 'var(--orange)',  border: 'rgba(255,107,53,0.2)' },
  archived:     { bg: 'rgba(100,100,120,0.1)', text: 'var(--text-3)',  border: 'var(--border)' },
}
 
// Must match the Worker's ADMIN_AUTH_MODE. Set VITE_ADMIN_AUTH=access in the Pages
// build only when the Worker runs in Cloudflare Access mode; otherwise the shared key prompt is shown.
const ACCESS_MODE = import.meta.env.VITE_ADMIN_AUTH === 'access'
const SESSION_EXPIRED = 'Session expired — sign in again'
const NOT_AUTHORIZED = 'This account is not authorized for admin access'
const LOGIN_CHANNEL = 'portfolio-admin'
const FOCUSABLE = 'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

class SessionError extends Error {}
// A valid Access identity that is not in ADMIN_EMAILS (Worker 403): signing in again will not help.
class AccessDeniedError extends SessionError {}

// D1 datetime('now') is "YYYY-MM-DD HH:MM:SS" in UTC; Safari cannot parse the space form.
function formatLeadDate(value) {
  const d = new Date(typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(' ', 'T')}Z` : value)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString()
}

export default function AdminPanel({ workerUrl, onClose }) {
  const [authed, setAuthed] = useState(false)
  const [password, setPassword] = useState('')
  const [authError, setAuthError] = useState(false)
  const [tab, setTab] = useState('leads')

  // Leads state
  const [leads, setLeads] = useState([])
  const [leadsLoading, setLeadsLoading] = useState(false)
  const [nextCursor, setNextCursor] = useState(null)
  const [actionError, setActionError] = useState(null)
  const [loginNotice, setLoginNotice] = useState(null) // null | 'popup' | 'blocked'
  const [closeWarning, setCloseWarning] = useState(false)

  // Analytics state
  const [analytics, setAnalytics] = useState(null)
  const [analyticsLoading, setAnalyticsLoading] = useState(false)

  const adminKey = useRef('')

  // Admin requests carry the Cloudflare Access cookie (credentials) and, in
  // shared-key mode, the key held only in memory for this panel session.
  // redirect: 'manual' turns an expired Access session (a redirect to the login
  // page) into an explicit error instead of an opaque cross-origin failure.
  const adminFetch = useCallback(async (path, options = {}, key = adminKey.current) => {
    const headers = { 'X-Requested-With': 'XMLHttpRequest', ...(options.headers || {}) }
    if (key) headers['x-admin-key'] = key
    let res
    try {
      res = await fetch(`${workerUrl}${path}`, {
        ...options, headers, credentials: 'include', cache: 'no-store', redirect: 'manual',
      })
    } catch (err) {
      // Review D-1: with "Bypass OPTIONS" on, Cloudflare Access answers an expired
      // session (401 or login redirect) without CORS headers, so the browser reports a
      // network TypeError instead of a status. In Access mode, treat that as a lost
      // session: the panel offers sign-in and keeps unsaved notes for the retry. A real
      // network outage looks the same; signing in again is harmless then. Aborts
      // (AbortError) are not affected.
      if (ACCESS_MODE && err?.name === 'TypeError') throw new SessionError(SESSION_EXPIRED)
      throw err
    }
    if (res.type === 'opaqueredirect' || res.status === 401) throw new SessionError(SESSION_EXPIRED)
    if (ACCESS_MODE && res.status === 403) throw new AccessDeniedError(NOT_AUTHORIZED)
    return res
  }, [workerUrl])

  const signOut = useCallback((message) => {
    adminKey.current = ''
    setAuthed(false)
    setAuthError(message)
  }, [])

  // The editor binds every detail response and notes save to the lead it was
  // requested for (see src/lib/leadEditor.js). It calls the latest adminFetch via a ref.
  const apiRef = useRef({ adminFetch, signOut })
  useEffect(() => { apiRef.current = { adminFetch, signOut } }, [adminFetch, signOut])
  const [editor] = useState(() => {
    const call = async (path, options) => {
      try {
        const res = await apiRef.current.adminFetch(path, options)
        if (!res.ok) throw new Error(`${res.status}`)
        return res
      } catch (err) {
        if (err instanceof SessionError) apiRef.current.signOut(err.message)
        throw err
      }
    }
    return createLeadEditor({
      fetchDetail: async (id, signal) => (await (await call(`/leads/${id}`, { signal })).json()).lead,
      patchLead: async (id, fields) => {
        await call(`/leads/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(fields),
        })
      },
    })
  })
  const detail = useSyncExternalStore(editor.subscribe, editor.getState)
  const selectedLead = detail.lead

  // Flush typed notes and drop in-flight loads on sign-out and on close.
  useEffect(() => { if (!authed) editor.dispose() }, [authed, editor])
  useEffect(() => () => { editor.dispose() }, [editor])

  // Cloudflare Access mode: an existing Access session signs the admin in without a key.
  const probeSession = useCallback(async (isCancelled = () => false) => {
    try {
      const res = await adminFetch('/admin/session', {}, '')
      if (!isCancelled() && res.ok) { setAuthError(false); setLoginNotice(null); setAuthed(true) }
    } catch (err) {
      if (!isCancelled() && err instanceof AccessDeniedError) setAuthError(err.message)
    }
  }, [adminFetch])

  useEffect(() => {
    if (!ACCESS_MODE) return
    let cancelled = false
    probeSession(() => cancelled)
    return () => { cancelled = true }
  }, [probeSession])

  // Sign-in runs in a popup so this tab, and any unsaved notes held in memory,
  // survive (review L-2). The popup lands on /#admin-signed-in, which announces
  // completion on a same-origin BroadcastChannel; returning focus also re-checks.
  useEffect(() => {
    if (!ACCESS_MODE || authed) return
    const recheck = () => { probeSession() }
    let channel = null
    try {
      channel = new BroadcastChannel(LOGIN_CHANNEL)
      channel.onmessage = (e) => { if (e.data?.type === 'access-signed-in') recheck() }
    } catch { /* BroadcastChannel unavailable: the focus re-check still works */ }
    window.addEventListener('focus', recheck)
    return () => {
      window.removeEventListener('focus', recheck)
      channel?.close()
    }
  }, [authed, probeSession])

  const accessLogin = () => {
    const popup = window.open(`${workerUrl}/admin/login?popup=1`, 'portfolio-admin-login', 'popup,width=520,height=720')
    if (popup) { setLoginNotice('popup'); return }
    // Popup blocked. A same-tab sign-in reloads the page, which would drop unsaved notes.
    if (editor.hasUnsaved()) { setLoginNotice('blocked'); return }
    window.location.assign(`${workerUrl}/admin/login`)
  }

  const sameTabLogin = () => {
    editor.discardUnsaved()
    window.location.assign(`${workerUrl}/admin/login`)
  }

  // After signing in again (either mode), resend notes whose save failed.
  useEffect(() => { if (authed) editor.retryUnsaved() }, [authed, editor])

  // Warn before leaving the page while notes are unsaved (memory only, nothing is stored).
  useEffect(() => {
    const onBeforeUnload = (e) => {
      if (!editor.hasUnsaved()) return
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [editor])

  const handleLogin = async () => {
    if (!password.trim()) return
    try {
      const res = await adminFetch('/admin/session', {}, password)
      if (res.status === 429) { setAuthError('Too many attempts — try again later'); return }
      if (!res.ok) { setAuthError('Admin unavailable'); return }
      adminKey.current = password
      setPassword('')
      setAuthError(false)
      setAuthed(true)
    } catch (err) {
      setAuthError(err instanceof SessionError ? 'Invalid key' : 'Admin unavailable')
    }
  }

  // Lead summaries, newest first, one bounded page at a time.
  const fetchLeads = useCallback(async (cursor = null) => {
    setLeadsLoading(true)
    try {
      const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''
      const res = await adminFetch(`/leads${qs}`)
      if (!res.ok) throw new Error(`${res.status}`)
      const data = await res.json()
      setLeads(prev => (cursor ? [...prev, ...(data.leads || [])] : (data.leads || [])))
      setNextCursor(data.next_cursor || null)
    } catch (err) {
      if (err instanceof SessionError) signOut(err.message)
      else setActionError('Could not load leads')
    }
    finally { setLeadsLoading(false) }
  }, [adminFetch, signOut])

  const fetchAnalytics = useCallback(async () => {
    setAnalyticsLoading(true)
    try {
      const res = await adminFetch('/analytics')
      if (!res.ok) throw new Error(`${res.status}`)
      const data = await res.json()
      setAnalytics(data)
    } catch (err) {
      if (err instanceof SessionError) signOut(err.message)
    }
    finally { setAnalyticsLoading(false) }
  }, [adminFetch, signOut])

  useEffect(() => {
    if (!authed) return
    if (tab === 'leads') fetchLeads()
    if (tab === 'analytics') fetchAnalytics()
  }, [authed, tab, fetchLeads, fetchAnalytics])

  const updateStatus = async (leadId, status) => {
    setActionError(null)
    try {
      await editor.setStatus(leadId, status)
      setLeads(prev => prev.map(l => l.id === leadId ? { ...l, status } : l))
    } catch {
      setActionError(`Status for lead #${leadId} was not saved`)
    }
  }

  // The list holds summaries only; the message and notes load per lead.
  const selectLead = (lead) => {
    setActionError(null)
    editor.select(lead)
  }
 
  // Every close path (Escape, backdrop, ✕, Cancel) first sends debounced notes and
  // waits for in-flight saves. If any notes are still unsaved, the panel stays open
  // and asks before discarding them.
  const onCloseRef = useRef(onClose)
  useEffect(() => { onCloseRef.current = onClose }, [onClose])
  const requestClose = useCallback(async () => {
    await editor.flush()
    if (editor.hasUnsaved()) { setCloseWarning(true); return }
    onCloseRef.current()
  }, [editor])
  const discardAndClose = () => {
    editor.discardUnsaved()
    setCloseWarning(false)
    onCloseRef.current()
  }

  // Close on backdrop click
  const handleBackdrop = (e) => {
    if (e.target === e.currentTarget) requestClose()
  }

  // Dialog keyboard support: focus moves into the panel and stays there (Tab and
  // Shift+Tab wrap, focus that escapes is pulled back), Escape requests close, and
  // focus returns to where it was when the panel closes.
  const dialogRef = useRef(null)
  const requestCloseRef = useRef(requestClose)
  useEffect(() => { requestCloseRef.current = requestClose }, [requestClose])
  useEffect(() => {
    const previous = document.activeElement
    if (!dialogRef.current?.contains(document.activeElement)) dialogRef.current?.focus()
    const onKey = (e) => {
      if (e.key === 'Escape') { requestCloseRef.current(); return }
      if (e.key !== 'Tab') return
      const root = dialogRef.current
      if (!root) return
      const items = [...root.querySelectorAll(FOCUSABLE)].filter(el => el.getClientRects().length > 0)
      if (items.length === 0) { e.preventDefault(); root.focus(); return }
      const first = items[0]
      const last = items[items.length - 1]
      const active = document.activeElement
      if (!root.contains(active)) { e.preventDefault(); (e.shiftKey ? last : first).focus() }
      else if (e.shiftKey && (active === first || active === root)) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus() }
    }
    const onFocusIn = (e) => {
      const root = dialogRef.current
      if (root && !root.contains(e.target)) root.focus()
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('focusin', onFocusIn)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('focusin', onFocusIn)
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])

  // Signing in or out swaps the dialog content; keep focus inside the dialog
  // instead of losing it to <body> when the focused button disappears.
  useEffect(() => {
    const root = dialogRef.current
    if (root && !root.contains(document.activeElement)) root.focus()
  }, [authed])

  return (
    <div
      onClick={handleBackdrop}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,0.7)',
        backdropFilter: 'blur(4px)',
        zIndex: 9999,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Admin panel"
        tabIndex={-1}
        style={{
        background: 'var(--bg-2)',
        border: '1px solid var(--border-2)',
        borderRadius: 'var(--radius-lg)',
        width: '100%',
        maxWidth: authed ? 900 : 400,
        maxHeight: '90vh',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        boxShadow: 'var(--shadow-lg)',
      }}>
 
        {closeWarning && (
          <div role="alert" style={{ margin: 16, padding: '10px 12px', border: '1px solid var(--orange)', borderRadius: 'var(--radius)', color: 'var(--orange)', fontSize: '0.8rem', fontFamily: 'var(--font-mono)' }}>
            <p style={{ marginBottom: 8 }}>
              Notes for {detail.unsavedIds.length || 1} lead(s) are not saved. They are kept only in this tab
              {authed ? '. Retry, or discard them and close.' : '. Sign in again to save them, or discard them and close.'}
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-outline" style={{ fontSize: '0.75rem', padding: '4px 10px' }} onClick={() => setCloseWarning(false)}>Keep open</button>
              {authed && (
                <button type="button" className="btn btn-ghost" style={{ fontSize: '0.75rem', padding: '4px 10px' }} onClick={() => { setCloseWarning(false); editor.retryUnsaved() }}>Retry saving</button>
              )}
              <button type="button" className="btn btn-ghost" style={{ fontSize: '0.75rem', padding: '4px 10px', color: 'var(--orange)' }} onClick={discardAndClose}>Discard and close</button>
            </div>
          </div>
        )}

        {/* ── Login screen ── */}
        {!authed ? (
          <div style={{ padding: 32 }}>
            <div style={{ textAlign: 'center', marginBottom: 28 }}>
              <div style={{ fontSize: '2rem', marginBottom: 10 }}>🔒</div>
              <h3 style={{ fontFamily: 'var(--font-display)', fontSize: '1.2rem', marginBottom: 4 }}>
                Admin Access
              </h3>
              <p style={{ color: 'var(--text-3)', fontSize: '0.82rem', fontFamily: 'var(--font-mono)' }}>
                {ACCESS_MODE ? 'Sign in with your Cloudflare Access identity' : 'Enter your admin key to continue'}
              </p>
            </div>
            {ACCESS_MODE ? (
              <>
                {authError && (
                  <p role="alert" style={{ color: 'var(--orange)', fontSize: '0.78rem', marginBottom: 10, fontFamily: 'var(--font-mono)' }}>
                    ⚠ {authError}
                  </p>
                )}
                {detail.unsavedIds.length > 0 && (
                  <p role="status" style={{ color: 'var(--text-2)', fontSize: '0.75rem', marginBottom: 10, fontFamily: 'var(--font-mono)' }}>
                    Unsaved notes for {detail.unsavedIds.length} lead(s) are kept in this tab and will be saved after you sign in.
                  </p>
                )}
                {loginNotice === 'popup' && (
                  <p role="status" style={{ color: 'var(--text-2)', fontSize: '0.75rem', marginBottom: 10, fontFamily: 'var(--font-mono)' }}>
                    Complete sign-in in the new window. This panel continues when you return.
                  </p>
                )}
                {loginNotice === 'blocked' && (
                  <div role="alert" style={{ color: 'var(--orange)', fontSize: '0.75rem', marginBottom: 10, fontFamily: 'var(--font-mono)' }}>
                    <p style={{ marginBottom: 6 }}>The sign-in window was blocked. Allow pop-ups for this site and try again. Signing in from this tab reloads the page and loses unsaved notes.</p>
                    <button type="button" className="btn btn-ghost" style={{ fontSize: '0.72rem', padding: '2px 8px' }} onClick={sameTabLogin}>Sign in here and discard unsaved notes</button>
                  </div>
                )}
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" className="btn btn-outline" style={{ flex: 1 }} onClick={requestClose}>Cancel</button>
                  <button type="button" className="btn btn-primary" style={{ flex: 1 }} onClick={accessLogin}>Sign in →</button>
                </div>
              </>
            ) : (<>
            <input
              type="password"
              value={password}
              onChange={e => { setPassword(e.target.value); setAuthError(false) }}
              onKeyDown={e => e.key === 'Enter' && handleLogin()}
              placeholder="Admin key"
              aria-label="Admin key"
              autoComplete="off"
              autoFocus
              style={{
                width: '100%',
                padding: '11px 14px',
                background: 'var(--surface)',
                border: `1px solid ${authError ? 'var(--orange)' : 'var(--border)'}`,
                borderRadius: 'var(--radius)',
                color: 'var(--text)',
                fontFamily: 'var(--font-mono)',
                fontSize: '0.9rem',
                marginBottom: 12,
                outline: 'none',
              }}
            />
            {authError && (
              <p role="alert" style={{ color: 'var(--orange)', fontSize: '0.78rem', marginBottom: 10, fontFamily: 'var(--font-mono)' }}>
                ⚠ {authError}
              </p>
            )}
            {detail.unsavedIds.length > 0 && (
              <p role="status" style={{ color: 'var(--text-2)', fontSize: '0.75rem', marginBottom: 10, fontFamily: 'var(--font-mono)' }}>
                Unsaved notes for {detail.unsavedIds.length} lead(s) are kept in this tab and will be saved after you unlock.
              </p>
            )}
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="btn btn-outline" style={{ flex: 1 }} onClick={requestClose}>Cancel</button>
              <button type="button" className="btn btn-primary" style={{ flex: 1 }} onClick={handleLogin}>Unlock →</button>
            </div>
            </>)}
          </div>
        ) : (
          <>
            {/* ── Header ── */}
            <div style={{
              padding: '16px 20px',
              borderBottom: '1px solid var(--border)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexShrink: 0,
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <span style={{ fontFamily: 'var(--font-display)', fontWeight: 700, fontSize: '0.95rem' }}>
                  Admin Panel
                </span>
                <div style={{ display: 'flex', gap: 4 }}>
                  {['leads', 'analytics'].map(t => (
                    <button
                      key={t}
                      type="button"
                      aria-pressed={tab === t}
                      onClick={() => setTab(t)}
                      style={{
                        padding: '5px 14px',
                        borderRadius: 6,
                        fontSize: '0.78rem',
                        fontWeight: 600,
                        background: tab === t ? 'var(--accent)' : 'transparent',
                        color: tab === t ? '#000' : 'var(--text-2)',
                        border: tab === t ? 'none' : '1px solid var(--border)',
                        cursor: 'pointer',
                        textTransform: 'capitalize',
                      }}
                    >
                      {t}
                    </button>
                  ))}
                </div>
              </div>
              <button
                type="button"
                aria-label="Close admin panel"
                onClick={requestClose}
                style={{ background: 'none', border: 'none', color: 'var(--text-3)', fontSize: '1.2rem', cursor: 'pointer', padding: '4px 8px' }}
              >
                ✕
              </button>
            </div>
 
            {/* ── Leads Tab ── */}
            {tab === 'leads' && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.4fr', flex: 1, overflow: 'hidden', minHeight: 0 }}>
                {/* Lead list */}
                <div style={{ borderRight: '1px solid var(--border)', overflowY: 'auto' }}>
                  <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: '0.7rem', color: 'var(--text-3)' }}>
                      {leads.length}{nextCursor ? '+' : ''} LEADS
                    </span>
                    <button className="btn btn-ghost" style={{ fontSize: '0.72rem', padding: '4px 10px' }} onClick={() => fetchLeads()}>
                      ↻ Refresh
                    </button>
                  </div>
                  {leadsLoading && leads.length === 0 ? (
                    <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-3)', fontFamily: 'var(--font-mono)', fontSize: '0.8rem' }}>
                      Loading...
                    </div>
                  ) : leads.length === 0 ? (
                    <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-3)', fontFamily: 'var(--font-mono)', fontSize: '0.8rem' }}>
                      No leads yet
                    </div>
                  ) : (
                    leads.map(lead => {
                      const sc = STATUS_COLORS[lead.status] || STATUS_COLORS.new
                      const isSelected = selectedLead?.id === lead.id
                      return (
                        <button
                          type="button"
                          key={lead.id}
                          aria-current={isSelected ? 'true' : undefined}
                          onClick={() => selectLead(lead)}
                          style={{
                            display: 'block',
                            width: '100%',
                            textAlign: 'left',
                            font: 'inherit',
                            color: 'inherit',
                            border: 'none',
                            padding: '12px 16px',
                            borderBottom: '1px solid var(--border)',
                            cursor: 'pointer',
                            background: isSelected ? 'var(--surface-2)' : 'transparent',
                            transition: 'background 0.15s',
                          }}
                        >
                          <span style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 4 }}>
                            <span style={{ fontWeight: 600, fontSize: '0.875rem' }}>{lead.name}</span>
                            <span style={{
                              fontSize: '0.65rem',
                              fontFamily: 'var(--font-mono)',
                              padding: '1px 7px',
                              borderRadius: 100,
                              background: sc.bg,
                              color: sc.text,
                              border: `1px solid ${sc.border}`,
                              flexShrink: 0,
                              marginLeft: 6,
                            }}>
                              {lead.status || 'new'}
                            </span>
                          </span>
                          <span style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-3)', marginBottom: 2 }}>{lead.email}</span>
                          {lead.subject && (
                            <span style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-2)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {lead.subject}
                            </span>
                          )}
                          <span style={{ display: 'block', fontSize: '0.7rem', color: 'var(--text-3)', marginTop: 4, fontFamily: 'var(--font-mono)' }}>
                            {formatLeadDate(lead.created_at)}
                          </span>
                        </button>
                      )
                    })
                  )}
                  {nextCursor && (
                    <div style={{ padding: 12, textAlign: 'center' }}>
                      <button className="btn btn-ghost" style={{ fontSize: '0.72rem', padding: '4px 10px' }} disabled={leadsLoading} onClick={() => fetchLeads(nextCursor)}>
                        {leadsLoading ? 'Loading...' : 'Load more'}
                      </button>
                    </div>
                  )}
                </div>
 
                {/* Lead detail */}
                <div style={{ overflowY: 'auto', padding: '20px' }}>
                  {(actionError || detail.backgroundError) && (
                    <div role="alert" style={{ marginBottom: 16, padding: '8px 12px', border: '1px solid var(--orange)', borderRadius: 'var(--radius)', color: 'var(--orange)', fontSize: '0.78rem', fontFamily: 'var(--font-mono)', display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <span>⚠ {actionError || detail.backgroundError}</span>
                      <span style={{ display: 'flex', gap: 4 }}>
                        {detail.unsavedIds.length > 0 && (
                          <button type="button" className="btn btn-ghost" style={{ fontSize: '0.7rem', padding: '0 6px' }} onClick={() => editor.retryUnsaved()}>Retry saving</button>
                        )}
                        <button type="button" aria-label="Dismiss message" className="btn btn-ghost" style={{ fontSize: '0.7rem', padding: '0 6px' }} onClick={() => { setActionError(null); editor.clearBackgroundError() }}>✕</button>
                      </span>
                    </div>
                  )}
                  {!selectedLead ? (
                    <div style={{ textAlign: 'center', color: 'var(--text-3)', fontFamily: 'var(--font-mono)', fontSize: '0.8rem', marginTop: 40 }}>
                      Select a lead to view details
                    </div>
                  ) : (
                    <>
                      <div style={{ marginBottom: 20 }}>
                        <h3 style={{ fontSize: '1.1rem', marginBottom: 4 }}>{selectedLead.name}</h3>
                        <a href={`mailto:${selectedLead.email}`} style={{ fontSize: '0.85rem', color: 'var(--accent)' }}>{selectedLead.email}</a>
                        {selectedLead.subject && (
                          <div style={{ marginTop: 8, fontStyle: 'italic', color: 'var(--text-2)', fontSize: '0.875rem' }}>
                            "{selectedLead.subject}"
                          </div>
                        )}
                      </div>
 
                      {/* Status selector */}
                      <div style={{ marginBottom: 20 }}>
                        <div style={{ fontFamily: 'var(--font-mono)', fontSize: '0.68rem', color: 'var(--text-3)', marginBottom: 8, letterSpacing: '0.08em' }}>
                          STATUS
                        </div>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {STATUS_OPTIONS.map(s => {
                            const sc = STATUS_COLORS[s]
                            const active = (selectedLead.status || 'new') === s
                            return (
                              <button
                                key={s}
                                type="button"
                                aria-pressed={active}
                                onClick={() => updateStatus(selectedLead.id, s)}
                                disabled={detail.status !== 'ready'}
                                style={{
                                  padding: '4px 12px',
                                  borderRadius: 100,
                                  fontSize: '0.72rem',
                                  fontFamily: 'var(--font-mono)',
                                  cursor: 'pointer',
                                  background: active ? sc.bg : 'transparent',
                                  color: active ? sc.text : 'var(--text-3)',
                                  border: `1px solid ${active ? sc.border : 'var(--border)'}`,
                                  transition: 'all 0.15s',
                                }}
                              >
                                {s}
                              </button>
                            )
                          })}
                        </div>
                      </div>
 
                      {/* Message */}
                      <div style={{ marginBottom: 20 }}>
                        <div style={{ fontFamily: 'var(--font-mono)', fontSize: '0.68rem', color: 'var(--text-3)', marginBottom: 8, letterSpacing: '0.08em' }}>
                          MESSAGE
                        </div>
                        <div style={{
                          padding: '12px 14px',
                          background: 'var(--surface)',
                          border: '1px solid var(--border)',
                          borderRadius: 'var(--radius)',
                          fontSize: '0.85rem',
                          color: 'var(--text-2)',
                          lineHeight: 1.65,
                          whiteSpace: 'pre-wrap',
                        }}>
                          {detail.status === 'loading' ? 'Loading...' : detail.status === 'error' ? (
                            <span role="alert" style={{ color: 'var(--orange)' }}>
                              {detail.error}{' '}
                              <button className="btn btn-ghost" style={{ fontSize: '0.72rem', padding: '2px 8px' }} onClick={() => editor.retry()}>Retry</button>
                            </span>
                          ) : selectedLead.message}
                        </div>
                      </div>
 
                      {/* Notes (auto-save) */}
                      <div>
                        <div style={{ fontFamily: 'var(--font-mono)', fontSize: '0.68rem', color: 'var(--text-3)', marginBottom: 8, letterSpacing: '0.08em', display: 'flex', justifyContent: 'space-between' }}>
                          <span>NOTES</span>
                          <span aria-live="polite" style={{ color: detail.saveState === 'error' ? 'var(--orange)' : 'var(--green)', fontSize: '0.62rem' }}>
                            {{ pending: 'unsaved…', saving: 'saving…', saved: 'saved', error: 'not saved — kept in this tab, retrying after sign-in' }[detail.saveState] || 'auto-saves'}
                          </span>
                        </div>
                        <textarea
                          value={detail.notes}
                          onChange={e => editor.editNotes(e.target.value)}
                          placeholder="Add notes about this lead..."
                          aria-label={`Notes for lead #${selectedLead.id}`}
                          rows={4}
                          disabled={detail.status !== 'ready'}
                          style={{
                            width: '100%',
                            padding: '10px 14px',
                            background: 'var(--surface)',
                            border: '1px solid var(--border)',
                            borderRadius: 'var(--radius)',
                            color: 'var(--text)',
                            fontFamily: 'var(--font-body)',
                            fontSize: '0.85rem',
                            resize: 'vertical',
                            outline: 'none',
                            lineHeight: 1.6,
                          }}
                          onFocus={e => e.target.style.borderColor = 'var(--accent)'}
                          onBlur={e => e.target.style.borderColor = 'var(--border)'}
                        />
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
 
            {/* ── Analytics Tab ── */}
            {tab === 'analytics' && (
              <div style={{ overflowY: 'auto', padding: 24, flex: 1 }}>
                {analyticsLoading ? (
                  <div style={{ textAlign: 'center', color: 'var(--text-3)', fontFamily: 'var(--font-mono)', fontSize: '0.8rem', marginTop: 40 }}>
                    Loading analytics...
                  </div>
                ) : !analytics ? (
                  <div style={{ textAlign: 'center', color: 'var(--text-3)', fontSize: '0.8rem' }}>No data yet</div>
                ) : (
                  <>
                    {/* Summary cards */}
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: 12, marginBottom: 28 }}>
                      {[
                        { label: 'Portfolio Visits', value: analytics.site_visits ?? 0, color: 'var(--accent)' },
                        { label: 'Resume Views', value: analytics.resume_views ?? 0, color: 'var(--accent)' },
                        { label: 'Resume Downloads', value: analytics.resume_downloads ?? 0, color: 'var(--text)' },
                        { label: 'Contact Submissions', value: analytics.contact_submissions ?? 0, color: 'var(--green)' },
                        { label: 'Total Project Clicks', value: analytics.total_project_clicks ?? 0, color: 'var(--orange)' },
                      ].map(stat => (
                        <div key={stat.label} className="card" style={{ padding: '14px 16px', textAlign: 'center' }}>
                          <div style={{ fontFamily: 'var(--font-display)', fontSize: '1.6rem', fontWeight: 800, color: stat.color, lineHeight: 1 }}>
                            {stat.value}
                          </div>
                          <div style={{ fontFamily: 'var(--font-mono)', fontSize: '0.62rem', color: 'var(--text-3)', marginTop: 6, letterSpacing: '0.05em' }}>
                            {stat.label.toUpperCase()}
                          </div>
                        </div>
                      ))}
                    </div>
 
                    {/* Per-project clicks */}
                    {analytics.project_clicks && (
                      <div>
                        <div style={{ fontFamily: 'var(--font-mono)', fontSize: '0.7rem', color: 'var(--text-3)', letterSpacing: '0.1em', marginBottom: 14 }}>
                          PROJECT CLICKS
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                          {Object.entries(analytics.project_clicks).map(([project, count]) => {
                            const max = Math.max(...Object.values(analytics.project_clicks))
                            const pct = max > 0 ? (count / max) * 100 : 0
                            return (
                              <div key={project}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 5 }}>
                                  <span style={{ fontSize: '0.85rem', fontWeight: 500 }}>{project}</span>
                                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: '0.78rem', color: 'var(--text-2)' }}>{count}</span>
                                </div>
                                <div style={{ height: 5, background: 'var(--surface-2)', borderRadius: 3 }}>
                                  <div style={{
                                    height: '100%',
                                    width: `${pct}%`,
                                    background: 'var(--accent)',
                                    borderRadius: 3,
                                    transition: 'width 0.6s ease',
                                  }} />
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}