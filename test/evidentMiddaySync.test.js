const test = require('node:test')
const assert = require('node:assert/strict')
const { planEvidentDay } = require('../src/services/evidentCaseSync')
const { runEvidentMiddaySyncJob } = require('../src/jobs/evidentMiddaySync')

const openReport = (refs) => ({
  consistent: true, total: refs.length,
  cases: refs.map((ref) => ({ ref, customerName: 'DR. TEST', code: 'A1', evidentStatus: ref === '2' ? 'Complete' : 'Arrived' })),
})

test('a midday snapshot updates statuses and adds cases but never closes one', () => {
  const current = new Map([['1', { evident_status: 'Arrived' }], ['2', { evident_status: 'Arrived' }], ['3', { evident_status: 'Arrived' }]])
  const midday = planEvidentDay({ date: '2026-12-09', open: openReport(['1', '2', '4']), current, closeMissing: false })
  assert.deepEqual(midday.closures, []) // case 3 shipped this morning: the evening reports handle it
  assert.deepEqual(midday.upserts.map((u) => [u.ref, u.exists, u.evidentStatus]), [['1', true, 'Arrived'], ['2', true, 'Complete'], ['4', false, 'Arrived']])
  const evening = planEvidentDay({ date: '2026-12-09', open: openReport(['1', '2', '4']), current })
  assert.deepEqual(evening.closures.map((c) => c.ref), ['3']) // the morning sync still closes as before
})

const baseDeps = (over = {}) => {
  const calls = { claimed: [], released: [], synced: [], notified: [], alerts: [] }
  const deps = {
    enabled: () => true,
    today: '2026-12-09',
    appliedDates: async () => new Set(Array.from({ length: 40 }, (_, i) => { const d = new Date(Date.UTC(2026, 10, 1 + i)); return d.toISOString().slice(0, 10) }).filter((d) => d < '2026-12-09')),
    claim: async (job, day) => { calls.claimed.push(day); return true },
    release: async (job, day) => { calls.released.push(day) },
    sync: async (day) => { calls.synced.push(day); return { date: day, found: true, statusChanges: 3, newCases: 1 } },
    statusEmailsEnabled: () => true,
    notifyNew: async () => { calls.notified.push('new'); return {} },
    notify: async () => { calls.notified.push('status'); return {} },
    alert: async (m) => { calls.alerts.push(m.subject) },
    ...over,
  }
  return { deps, calls }
}

test('runs after the morning sync, then sends the doctor emails', async () => {
  const { deps, calls } = baseDeps()
  assert.equal(await runEvidentMiddaySyncJob({ deps }), 'ran')
  assert.deepEqual(calls.synced, ['2026-12-09'])
  assert.deepEqual(calls.notified, ['new', 'status'])
})

test('waits while the morning sync has not applied an earlier day', async () => {
  const { deps, calls } = baseDeps({ appliedDates: async () => new Set(['2026-12-07']) })
  assert.equal(await runEvidentMiddaySyncJob({ deps }), 'waiting-for-morning-sync')
  assert.deepEqual(calls.synced, [])
  assert.deepEqual(calls.claimed, [])
})

test('no midday email yet: nothing saved, and a later trigger can still run', async () => {
  const { deps, calls } = baseDeps({ sync: async (day) => ({ date: day, found: false }) })
  assert.equal(await runEvidentMiddaySyncJob({ deps }), 'no-email')
  assert.deepEqual(calls.released, ['2026-12-09'])
  assert.deepEqual(calls.notified, [])
})

test('a failure is reported to the approver and can be retried', async () => {
  const { deps, calls } = baseDeps({ sync: async () => { throw new Error('quota') } })
  assert.equal(await runEvidentMiddaySyncJob({ deps }), 'failed')
  assert.deepEqual(calls.released, ['2026-12-09'])
  assert.match(calls.alerts[0], /midday case update failed/)
})

test('no doctor emails while status emails are off; nothing at all while the midday update is off', async () => {
  const off = baseDeps({ statusEmailsEnabled: () => false })
  assert.equal(await runEvidentMiddaySyncJob({ deps: off.deps }), 'ran')
  assert.deepEqual(off.calls.notified, [])
  const disabled = baseDeps({ enabled: () => false })
  assert.equal(await runEvidentMiddaySyncJob({ deps: disabled.deps }), 'disabled')
  assert.deepEqual(disabled.calls.synced, [])
  delete process.env.EVIDENT_MIDDAY_SYNC_ENABLED
  assert.equal(await runEvidentMiddaySyncJob({ deps: { ...disabled.deps, enabled: undefined } }), 'disabled')
})
