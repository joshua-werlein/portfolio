import { useEffect, useImperativeHandle, useRef } from 'react'

// Same site key and script element as JobFitChecker (which keeps its own inline
// loader); each form uses its own `action`. The Worker pins the hostname and the
// action when it verifies the token, so a Job Fit token cannot send a contact.
export const TURNSTILE_SITE_KEY = '0x4AAAAAAEYDe6qRWV7CNOdI'
const SCRIPT_ID = 'cf-turnstile-script'
const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js'

/**
 * Explicitly rendered Turnstile widget. The widget lives and dies with this
 * component, so a form that unmounts (for example after a successful send) gets a
 * fresh widget when it comes back. `ref.reset()` clears the single-use token.
 */
export default function TurnstileWidget({ action, onToken, onFail, ref }) {
  const containerRef = useRef(null)
  const widgetIdRef = useRef(null)
  const callbacks = useRef({ onToken, onFail })
  useEffect(() => { callbacks.current = { onToken, onFail } }, [onToken, onFail])

  useImperativeHandle(ref, () => ({
    reset() {
      if (window.turnstile && widgetIdRef.current) window.turnstile.reset(widgetIdRef.current)
      callbacks.current.onToken(null)
    },
  }), [])

  useEffect(() => {
    let disposed = false
    const render = () => {
      if (disposed || !containerRef.current || !window.turnstile || widgetIdRef.current) return
      widgetIdRef.current = window.turnstile.render(containerRef.current, {
        sitekey: TURNSTILE_SITE_KEY,
        action,
        callback: token => callbacks.current.onToken(token),
        'expired-callback': () => callbacks.current.onToken(null),
        'error-callback': () => { callbacks.current.onToken(null); callbacks.current.onFail?.() },
      })
    }
    const scriptFailed = () => { if (!disposed) callbacks.current.onFail?.() }

    let script = null
    if (window.turnstile) {
      render()
    } else {
      script = document.getElementById(SCRIPT_ID)
      if (!script) {
        script = document.createElement('script')
        script.id = SCRIPT_ID
        script.src = SCRIPT_SRC
        script.async = true
        script.defer = true
        document.head.appendChild(script)
      }
      script.addEventListener('load', render)
      script.addEventListener('error', scriptFailed)
    }
    return () => {
      disposed = true
      script?.removeEventListener('load', render)
      script?.removeEventListener('error', scriptFailed)
      if (window.turnstile && widgetIdRef.current) {
        try { window.turnstile.remove(widgetIdRef.current) } catch { /* already gone */ }
      }
      widgetIdRef.current = null
    }
  }, [action])

  return <div ref={containerRef} />
}
