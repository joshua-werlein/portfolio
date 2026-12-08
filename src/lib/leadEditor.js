// Lead detail and notes editor state for the admin panel (framework-free, unit-tested).
//
// Fixes the cross-lead notes race found in the 2026-12-06 independent review:
// a slow detail response for lead A must never populate the editor, enable it, or
// be saved while lead B is selected. Rules:
//   - Every selection starts a new generation and aborts the previous request.
//     Abort alone is not enough (a response may already have resolved), so every
//     completion, error and cleanup path checks the generation before touching state.
//   - A detail response must carry the requested id.
//   - The editor accepts input only while the selected lead's detail is loaded ("ready").
//     A failed load stays disabled until retried.
//   - A pending debounced save is bound to the lead id and text it was typed for.
//     It is flushed to that lead on switch or close, never re-targeted.
//   - Saves run one at a time, in order, so an older PATCH cannot land after a newer one.
//   - Save failures are reported: on the current lead as saveState "error", and for a
//     lead that is no longer selected as backgroundError.
//   - Failed saves (for example an expired session) are kept in memory only, per lead,
//     until a later save for that lead succeeds. They are never written to browser
//     storage. retryUnsaved() resends them after sign-in, and reopening that lead
//     shows the unsaved text instead of the server copy (review L-2).

export function createLeadEditor({
  fetchDetail,            // (id, signal) => Promise<lead>
  patchLead,              // (id, fields) => Promise<void>, rejects on failure
  debounceMs = 1000,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = t => clearTimeout(t),
}) {
  let state = {
    leadId: null,
    lead: null,
    notes: '',
    status: 'idle',        // idle | loading | ready | error
    saveState: 'idle',     // idle | pending | saving | saved | error
    error: null,
    backgroundError: null,
    unsavedIds: [],        // lead ids whose latest notes failed to save (memory only)
  }
  let generation = 0
  let controller = null
  let pending = null       // { leadId, notes, timer }
  let saveChain = Promise.resolve()
  const latestSave = new Map() // leadId -> sequence of the newest save requested
  let saveSeq = 0
  const unsaved = new Map()    // leadId -> notes text whose save failed
  const listeners = new Set()

  const set = patch => {
    state = { ...state, ...patch }
    listeners.forEach(fn => fn())
  }

  const unsavedPatch = () => ({ unsavedIds: [...unsaved.keys()] })

  function persist(leadId, notes) {
    const seq = ++saveSeq
    latestSave.set(leadId, seq)
    const isCurrent = () => state.leadId === leadId && latestSave.get(leadId) === seq
    if (isCurrent()) set({ saveState: 'saving' })
    saveChain = saveChain.then(async () => {
      try {
        await patchLead(leadId, { notes })
        if (latestSave.get(leadId) === seq && unsaved.delete(leadId)) {
          set({ ...unsavedPatch(), ...(unsaved.size === 0 ? { backgroundError: null } : {}) })
        }
        if (isCurrent() && state.status === 'ready') set({ saveState: 'saved', lead: { ...state.lead, notes } })
      } catch {
        if (latestSave.get(leadId) !== seq) return // a newer save for this lead supersedes it
        unsaved.set(leadId, notes)
        if (state.leadId === leadId) set({ saveState: 'error', ...unsavedPatch() })
        else set({ backgroundError: `Notes for lead #${leadId} were not saved. They are kept in this tab until saved.`, ...unsavedPatch() })
      }
    })
    return saveChain
  }

  /** Resends every failed save (memory only), for example after signing in again. */
  function retryUnsaved() {
    for (const [leadId, notes] of [...unsaved]) persist(leadId, notes)
    return saveChain
  }

  /** True while typed notes are debounced or a failed save is waiting to be resent. */
  function hasUnsaved() {
    return pending !== null || unsaved.size > 0
  }

  /** Drops failed saves after the user explicitly chose to discard them. */
  function discardUnsaved() {
    unsaved.clear()
    set({ ...unsavedPatch(), backgroundError: null })
  }

  /** Sends any debounced notes to the lead they were typed for. */
  function flush() {
    if (!pending) return saveChain
    const { leadId, notes, timer } = pending
    pending = null
    clearTimer(timer)
    return persist(leadId, notes)
  }

  async function select(summary) {
    flush()
    const gen = ++generation
    controller?.abort()
    const ctrl = new AbortController()
    controller = ctrl
    set({ leadId: summary.id, lead: summary, notes: '', status: 'loading', saveState: 'idle', error: null })
    try {
      const lead = await fetchDetail(summary.id, ctrl.signal)
      if (gen !== generation) return
      if (!lead || lead.id !== summary.id) throw new Error('detail id mismatch')
      if (unsaved.has(summary.id)) {
        // Show the text the admin typed, not the older server copy, until it is saved.
        set({ lead, notes: unsaved.get(summary.id), status: 'ready', saveState: 'error' })
      } else {
        set({ lead, notes: typeof lead.notes === 'string' ? lead.notes : '', status: 'ready' })
      }
    } catch {
      if (gen !== generation) return
      set({ status: 'error', error: 'Could not load this lead. Retry before editing.' })
    } finally {
      if (gen === generation && controller === ctrl) controller = null
    }
  }

  /** Returns false (and changes nothing) unless the selected lead's detail is loaded. */
  function editNotes(text) {
    if (state.status !== 'ready' || state.leadId === null) return false
    const leadId = state.leadId
    set({ notes: text, saveState: 'pending' })
    if (pending) clearTimer(pending.timer)
    const timer = setTimer(() => {
      if (pending?.timer !== timer) return
      pending = null
      persist(leadId, text)
    }, debounceMs)
    pending = { leadId, notes: text, timer }
    return true
  }

  /** PATCHes status for an explicit lead id; updates the editor only if that lead is still shown. */
  async function setStatus(leadId, status) {
    await patchLead(leadId, { status })
    if (state.leadId === leadId && state.lead) set({ lead: { ...state.lead, status } })
  }

  function retry() {
    if (state.lead) return select(state.lead)
  }

  function clearBackgroundError() {
    set({ backgroundError: null })
  }

  /** Flushes typed notes and invalidates in-flight loads (panel close or sign-out). */
  function dispose() {
    const done = flush()
    generation++
    controller?.abort()
    controller = null
    return done
  }

  return {
    getState: () => state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    select, editNotes, setStatus, retry, flush, dispose, clearBackgroundError,
    retryUnsaved, hasUnsaved, discardUnsaved,
  }
}
