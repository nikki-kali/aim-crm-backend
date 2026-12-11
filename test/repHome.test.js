const test = require('node:test')
const assert = require('node:assert/strict')
const { buildNeedsYou } = require('../src/services/repHome')
const { computeRepMonthProgress } = require('../src/services/salesRepDailyReport')

test('"Needs you today" items, in order, in plain words', () => {
  const items = buildNeedsYou({
    staleLeads: [{ id: 'l1', doctor_name: 'Dr. Patel', days: 5 }],
    waitingWon: [{ id: 'l2', doctor_name: 'Dr. Kim', days: 8 }],
    shipped: [{ client_id: 'c1', doctor_name: 'Dr. Lee', count: 2 }],
  })
  assert.deepEqual(items.map((i) => i.text), [
    'Dr. Patel: follow up (5 days since last contact)',
    'Dr. Kim: marked Won 8 days ago, no case yet',
    'Dr. Lee: 2 cases shipped',
  ])
  assert.deepEqual(items.map((i) => i.kind), ['follow-up', 'waiting-first-case', 'shipped'])
  assert.equal(items[0].leadId, 'l1')
  assert.equal(items[1].leadId, 'l2')
  assert.equal(items[2].clientId, 'c1')
})

test('"Needs you today": one shipped case reads singular; empty input gives no items', () => {
  assert.equal(buildNeedsYou({ staleLeads: [], waitingWon: [], shipped: [{ client_id: 'c', doctor_name: 'Dr. A', count: 1 }] })[0].text, 'Dr. A: 1 case shipped')
  assert.deepEqual(buildNeedsYou({ staleLeads: [], waitingWon: [], shipped: [] }), [])
})

const goal = { target: 30000, current_value: 0, progress_pct: 0 }
const deps = (over = {}) => ({
  computeMonthlySalesGoal: async () => goal,
  evidentMtdForRep: async () => 12000,
  computeMonthlyDoctorsGoal: async () => ({ target: 12, current_value: 3, progress_pct: 25 }),
  doctorsOnlyNewDoctors: async () => ({ current: [{ firstCaseIso: '2026-12-02' }, { firstCaseIso: '2026-12-09' }], previous: [] }),
  ...over,
})

test('progress: sales from Evident\'s billed MTD, like the daily email', async () => {
  const p = await computeRepMonthProgress('williama@aimdentallab.com', '2026-12-11', deps())
  assert.deepEqual(p.salesGoal, { target: 30000, current_value: 12000, progress_pct: 40 })
  assert.deepEqual(p.doctorsGoal, { target: 12, current_value: 3, progress_pct: 25 })
})

test('progress: Evident MTD unavailable gives no sales figure (null, never 0)', async () => {
  const p = await computeRepMonthProgress('williama@aimdentallab.com', '2026-12-11', deps({ evidentMtdForRep: async () => null }))
  assert.equal(p.salesGoal, null)
})

test('progress: doctors-only rep has no sales goal; doctors from the new-doctors email', async () => {
  const p = await computeRepMonthProgress('frederick@aimdentallab.com', '2026-12-11', deps())
  assert.equal(p.salesGoal, null)
  assert.deepEqual(p.doctorsGoal, { target: 8, current_value: 2, progress_pct: 25 })
  const none = await computeRepMonthProgress('yoel@khdentallab.com', '2026-12-11', deps({ doctorsOnlyNewDoctors: async () => null }))
  assert.equal(none.doctorsGoal, null)
})
