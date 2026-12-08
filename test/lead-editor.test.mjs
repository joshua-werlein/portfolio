// Regression tests for the admin notes editor race (independent review 2026-12-06, Portfolio #1).
// Responses are resolved by hand to simulate delayed and out-of-order network completions.
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createLeadEditor } from '../src/lib/leadEditor.js'

const A = { id: 1, name: 'Synthetic A' }
const B = { id: 2, name: 'Synthetic B' }
const detail = (lead, notes) => ({ ...lead, message: `${lead.name} message`, status: 'new', notes })

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

let fetches, patches, timers, editor
const tick = () => new Promise(r => setImmediate(r))

function setup({ patchImpl } = {}) {
  fetches = []
  patches = []
  timers = []
  editor = createLeadEditor({
    fetchDetail: (id, signal) => {
      const d = deferred()
      fetches.push({ id, signal, ...d })
      return d.promise
    },
    patchLead: async (id, fields) => {
      patches.push({ id, fields })
      if (patchImpl) return patchImpl(id, fields)
    },
    setTimer: fn => { const t = { fn, cleared: false }; timers.push(t); return t },
    clearTimer: t => { if (t) t.cleared = true },
  })
}
const fireTimers = () => timers.filter(t => !t.cleared).forEach(t => { t.cleared = true; t.fn() })
const req = id => fetches.filter(f => f.id === id).at(-1)

beforeEach(() => setup())

describe('lead editor: delayed and out-of-order detail responses', () => {
  it('reviewer repro: B resolves, then stale A resolves — editor keeps B and saves only to B', async () => {
    const pa = editor.select(A)
    const pb = editor.select(B)
    req(2).resolve(detail(B, 'B notes'))
    await pb
    req(1).resolve(detail(A, 'A private notes'))
    await pa
    const s = editor.getState()
    assert.equal(s.leadId, 2)
    assert.equal(s.lead.id, 2)
    assert.equal(s.notes, 'B notes')
    assert.notEqual(s.notes, 'A private notes')
    assert.equal(s.status, 'ready')

    assert.equal(editor.editNotes('B notes + follow-up'), true)
    fireTimers()
    await editor.flush()
    assert.deepEqual(patches, [{ id: 2, fields: { notes: 'B notes + follow-up' } }])
  })

  it('stale A completing while B is still loading neither fills nor enables the editor', async () => {
    const pa = editor.select(A)
    editor.select(B)
    req(1).resolve(detail(A, 'A private notes'))
    await pa
    const s = editor.getState()
    assert.equal(s.leadId, 2)
    assert.equal(s.status, 'loading')
    assert.equal(s.notes, '')
    assert.equal(editor.editNotes('typed too early'), false)
    fireTimers()
    await tick()
    assert.equal(patches.length, 0)
  })

  it('aborts the superseded request', () => {
    editor.select(A)
    editor.select(B)
    assert.equal(req(1).signal.aborted, true)
    assert.equal(req(2).signal.aborted, false)
  })

  it('a failed load for B stays disabled even when stale A resolves later', async () => {
    const pa = editor.select(A)
    const pb = editor.select(B)
    req(2).reject(new Error('500'))
    await pb
    req(1).resolve(detail(A, 'A private notes'))
    await pa
    const s = editor.getState()
    assert.equal(s.leadId, 2)
    assert.equal(s.status, 'error')
    assert.equal(s.notes, '')
    assert.equal(editor.editNotes('x'), false)
    assert.equal(patches.length, 0)
  })

  it('a stale A failure does not disturb a loaded B', async () => {
    const pa = editor.select(A)
    const pb = editor.select(B)
    req(2).resolve(detail(B, 'B notes'))
    await pb
    req(1).reject(new Error('timeout'))
    await pa
    assert.equal(editor.getState().status, 'ready')
    assert.equal(editor.getState().error, null)
  })

  it('rejects a detail response whose id does not match the request', async () => {
    const pb = editor.select(B)
    req(2).resolve(detail(A, 'A private notes'))
    await pb
    assert.equal(editor.getState().status, 'error')
    assert.equal(editor.getState().notes, '')
  })

  it('retry reloads the selected lead and re-enables editing', async () => {
    const p1 = editor.select(B)
    req(2).reject(new Error('500'))
    await p1
    const p2 = editor.retry()
    req(2).resolve(detail(B, 'B notes'))
    await p2
    assert.equal(editor.getState().status, 'ready')
    assert.equal(editor.editNotes('ok'), true)
  })

  it('A → B → A: only the latest selection of A populates the editor', async () => {
    const first = editor.select(A)
    const firstReq = req(1)
    editor.select(B)
    const third = editor.select(A)
    const thirdReq = req(1)
    thirdReq.resolve(detail(A, 'A notes v2'))
    await third
    firstReq.resolve(detail(A, 'A notes v1 (stale)'))
    await first
    assert.equal(editor.getState().notes, 'A notes v2')
  })
})

describe('lead editor: saves stay bound to the lead they were typed for', () => {
  async function loaded(lead, notes) {
    const p = editor.select(lead)
    req(lead.id).resolve(detail(lead, notes))
    await p
  }

  it('switching leads flushes pending A notes to A, never to B', async () => {
    await loaded(A, 'A notes')
    editor.editNotes('A notes edited')
    const pb = editor.select(B)
    await editor.flush()
    assert.deepEqual(patches, [{ id: 1, fields: { notes: 'A notes edited' } }])
    req(2).resolve(detail(B, 'B notes'))
    await pb
    fireTimers() // the cancelled A timer must not fire a second save
    await tick()
    assert.equal(patches.length, 1)
    assert.equal(editor.getState().notes, 'B notes')
  })

  it('debounces typing into one save of the final text', async () => {
    await loaded(A, '')
    editor.editNotes('a')
    editor.editNotes('ab')
    editor.editNotes('abc')
    fireTimers()
    await editor.flush()
    assert.deepEqual(patches, [{ id: 1, fields: { notes: 'abc' } }])
    assert.equal(editor.getState().saveState, 'saved')
  })

  it('serialises saves so an older PATCH cannot land after a newer one', async () => {
    const order = []
    const gates = []
    setup({ patchImpl: (id, f) => { const d = deferred(); gates.push(d); order.push(`start:${f.notes}`); return d.promise.then(() => order.push(`end:${f.notes}`)) } })
    await loaded(A, '')
    editor.editNotes('first'); fireTimers()
    editor.editNotes('second'); fireTimers()
    await tick()
    assert.deepEqual(order, ['start:first']) // second waits for first
    gates[0].resolve(); await tick(); await tick()
    gates[1].resolve(); await editor.flush()
    assert.deepEqual(order, ['start:first', 'end:first', 'start:second', 'end:second'])
  })

  it('shows a save failure on the current lead', async () => {
    setup({ patchImpl: () => { throw new Error('500') } })
    await loaded(A, '')
    editor.editNotes('will fail')
    fireTimers()
    await editor.flush()
    assert.equal(editor.getState().saveState, 'error')
  })

  it('reports a failed save for a lead that is no longer selected', async () => {
    setup({ patchImpl: id => { if (id === 1) throw new Error('500') } })
    await loaded(A, '')
    editor.editNotes('A edit')
    editor.select(B)
    await editor.flush()
    assert.match(editor.getState().backgroundError, /lead #1/)
    assert.equal(editor.getState().saveState, 'idle')
  })

  it('a status update for a previous lead does not alter the current lead', async () => {
    await loaded(A, '')
    await loaded(B, '')
    await editor.setStatus(1, 'closed')
    assert.deepEqual(patches.at(-1), { id: 1, fields: { status: 'closed' } })
    assert.equal(editor.getState().lead.status, 'new')
    await editor.setStatus(2, 'contacted')
    assert.equal(editor.getState().lead.status, 'contacted')
  })

  it('dispose flushes typed notes and ignores late responses', async () => {
    await loaded(A, 'A')
    editor.editNotes('A final')
    const pb = editor.select(B)
    await editor.dispose()
    req(2).resolve(detail(B, 'B notes'))
    await pb
    assert.deepEqual(patches, [{ id: 1, fields: { notes: 'A final' } }])
    assert.equal(editor.getState().status, 'loading') // late B ignored after dispose
  })
})

describe('lead editor: session expiry keeps unsaved notes in memory (round 4, review L-2)', () => {
  const sessionDown = () => { let down = true; return { fail: (id, f) => { if (down && f.notes !== undefined) throw new Error('401') }, up: () => { down = false } } }

  it('keeps failed notes, reports them, and resends them after sign-in', async () => {
    const s = sessionDown()
    setup({ patchImpl: s.fail })
    const p = editor.select(A)
    req(1).resolve(detail(A, 'server'))
    await p
    editor.editNotes('typed just before expiry')
    fireTimers()
    await editor.flush()
    assert.equal(editor.getState().saveState, 'error')
    assert.deepEqual(editor.getState().unsavedIds, [1])
    assert.equal(editor.hasUnsaved(), true)

    s.up() // signed in again
    await editor.retryUnsaved()
    assert.deepEqual(patches.at(-1), { id: 1, fields: { notes: 'typed just before expiry' } })
    assert.deepEqual(editor.getState().unsavedIds, [])
    assert.equal(editor.getState().saveState, 'saved')
    assert.equal(editor.hasUnsaved(), false)
  })

  it('a flush on sign-out (dispose) that fails is kept, and reopening the lead shows the typed text', async () => {
    const s = sessionDown()
    setup({ patchImpl: s.fail })
    const p = editor.select(A)
    req(1).resolve(detail(A, 'server copy'))
    await p
    editor.editNotes('draft A')
    await editor.dispose() // pending debounced save flushed while the session is gone
    assert.deepEqual(editor.getState().unsavedIds, [1])

    const pb = editor.select(B)
    req(2).resolve(detail(B, 'B notes'))
    await pb
    assert.equal(editor.getState().notes, 'B notes')
    const pa = editor.select(A)
    req(1).resolve(detail(A, 'server copy'))
    await pa
    assert.equal(editor.getState().notes, 'draft A')
    assert.equal(editor.getState().saveState, 'error')
  })

  it('a failed save for a lead that is no longer shown is kept and reported, never re-targeted', async () => {
    const s = sessionDown()
    setup({ patchImpl: s.fail })
    const pa = editor.select(A)
    req(1).resolve(detail(A, ''))
    await pa
    editor.editNotes('A text')
    const pb = editor.select(B) // flushes A's text to A
    await editor.flush()
    assert.match(editor.getState().backgroundError, /lead #1/)
    req(2).resolve(detail(B, 'B'))
    await pb
    s.up()
    await editor.retryUnsaved()
    assert.ok(patches.every(x => x.id !== 2 || x.fields.notes !== 'A text'))
    assert.deepEqual(patches.at(-1), { id: 1, fields: { notes: 'A text' } })
    assert.equal(editor.getState().backgroundError, null)
  })

  it('a newer successful save clears an older failure for the same lead; discard drops the rest', async () => {
    let fail = true
    setup({ patchImpl: () => { if (fail) throw new Error('500') } })
    const p = editor.select(A)
    req(1).resolve(detail(A, ''))
    await p
    editor.editNotes('one'); fireTimers(); await editor.flush()
    assert.deepEqual(editor.getState().unsavedIds, [1])
    fail = false
    editor.editNotes('two'); fireTimers(); await editor.flush()
    assert.deepEqual(editor.getState().unsavedIds, [])
    fail = true
    editor.editNotes('three'); fireTimers(); await editor.flush()
    editor.discardUnsaved()
    assert.equal(editor.hasUnsaved(), false)
  })

  it('never writes notes to browser storage', async () => {
    const touched = []
    const trap = { getItem: k => touched.push(k), setItem: k => touched.push(k) }
    globalThis.localStorage = trap
    globalThis.sessionStorage = trap
    try {
      setup({ patchImpl: () => { throw new Error('401') } })
      const p = editor.select(A)
      req(1).resolve(detail(A, ''))
      await p
      editor.editNotes('secret'); fireTimers(); await editor.flush()
      await editor.retryUnsaved()
      assert.deepEqual(touched, [])
    } finally {
      delete globalThis.localStorage
      delete globalThis.sessionStorage
    }
  })
})
