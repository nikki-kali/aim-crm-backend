const test = require('node:test')
const assert = require('node:assert/strict')

const { summarizeChanges, analyzeCaseStatus, buildCaseStatusReportEmail, sendCaseStatusReport, previousBusinessDay, groupByCustomer } = require('../src/services/caseStatusReport')
const { runEvidentCrmSyncJob, CASE_STATUS_REPORT_JOB } = require('../src/jobs/evidentCrmSync')

const TODAY = '2026-12-11' // a Friday

const data = (over = {}) => ({
  today: TODAY,
  syncedThrough: '2026-12-10',
  windowStart: '2026-12-10',
  windowEnd: '2026-12-10',
  open: [
    { ref: '101', customer: 'Dr. A', product: 'Crown', status: 'Arrived', ship_date: '2026-12-11' },
    { ref: '102', customer: 'Dr. B', product: 'Bridge', status: 'Arrived', ship_date: '2026-12-08' },
    { ref: '103', customer: 'Dr. B', product: 'Night Guard', status: 'Input', ship_date: '2026-12-09' },
    { ref: '104', customer: 'Dr. C', product: 'Denture', status: 'Complete', ship_date: '2026-12-07' },
    { ref: '105', customer: 'Dr. D', product: 'Tray', status: 'Held', ship_date: '2026-12-01' },
    { ref: '106', customer: 'Dr. E', product: 'Model', status: 'Arrived', ship_date: null },
    { ref: '107', customer: 'Dr. F', product: 'Crown', status: 'Arrived', ship_date: '2026-12-15' },
  ],
  pickups: [
    { practice: 'Harbor Dental', address: '1 Bay St', time_window: '2-5 PM', case_count: 2, status: 'requested', brand: 'Kings Highway', pickup_date: '2026-12-11' },
    { practice: 'Old Request <b>', address: '2 Main St', time_window: null, case_count: 1, status: 'requested', brand: null, pickup_date: '2026-12-08' },
  ],
  sent: [
    { ref: '90', customer: 'Dr. A', from_status: 'Arrived' },
    { ref: '91', customer: 'Dr. A', from_status: 'Complete' },
    { ref: '92', customer: 'Dr. G', from_status: 'Arrived' },
  ],
  changes: [
    { from_status: null, to_status: 'Arrived', n: 5 },
    { from_status: 'Input', to_status: 'Arrived', n: 2 },
    { from_status: 'Arrived', to_status: 'Complete', n: 1 },
    { from_status: 'Arrived', to_status: 'Sent', n: 2 },
    { from_status: 'Complete', to_status: 'Sent', n: 1 },
    { from_status: 'Arrived', to_status: 'Held', n: 1 },
    { from_status: 'Held', to_status: 'Arrived', n: 3 },
  ],
  trend: [
    { day: '2026-12-10', from_status: 'Arrived', to_status: 'Sent', n: 89 },
    { day: '2026-12-09', from_status: null, to_status: 'Arrived', n: 93 },
  ],
  ...over,
})

test('status changes fall into plain categories', () => {
  const c = summarizeChanges(data().changes)
  assert.deepEqual(c, { newIn: 5, arrived: 2, complete: 1, sent: 3, onHold: 1, offHold: 3, closed: 0 })
  // A case new to the CRM that is already Sent counts as sent only.
  assert.deepEqual(summarizeChanges([{ from_status: null, to_status: 'Sent', n: 2 }]).sent, 2)
  assert.equal(summarizeChanges([{ from_status: null, to_status: 'Sent', n: 2 }]).newIn, 0)
})

test('due today, overdue, waiting to go out, on hold and no ship date are kept apart', () => {
  const a = analyzeCaseStatus(data())
  assert.deepEqual(a.counts, { open: 7, input: 1, arrived: 4, complete: 1, held: 1 })
  assert.deepEqual(a.dueToday.map((c) => c.ref), ['101'])
  assert.deepEqual(a.overdueWork.map((c) => c.ref), ['102', '103'], 'held and complete cases are not overdue work')
  assert.deepEqual(a.overdueArrived.map((c) => c.ref), ['102'], 'late production work')
  assert.deepEqual(a.overdueInput.map((c) => c.ref), ['103'], 'entered but never arrived')
  assert.deepEqual(a.waitingToGo.map((c) => c.ref), ['104'])
  assert.deepEqual(a.held.map((c) => c.ref), ['105'])
  assert.deepEqual(a.noShipDate.map((c) => c.ref), ['106'])
  assert.equal(a.sentAfterComplete, 1)
  assert.deepEqual(a.pickupsToday.map((p) => p.practice), ['Harbor Dental'])
  assert.equal(a.pickupsMissed.length, 1)
  assert.deepEqual(a.trend.map((t) => t.day), ['2026-12-10', '2026-12-09'], 'newest day first')
})

test('cases are grouped by customer, largest first', () => {
  assert.deepEqual(groupByCustomer(data().sent), [{ customer: 'Dr. A', refs: ['90', '91'] }, { customer: 'Dr. G', refs: ['92'] }])
})

test('the email shows every section with real figures and escapes names', () => {
  const { subject, html, summary } = buildCaseStatusReportEmail(data())
  assert.equal(subject, 'AIM Dental Lab Daily Case Status Report, Friday, December 11, 2026')
  for (const s of ['1. Scheduled for Pickup Today', '2. In Progress / Still in the Laboratory', '3. Sent Out and Waiting to Go Out', '4. Summary and Notes']) assert.ok(html.includes(s), s)
  assert.match(html, /Harbor Dental/)
  assert.match(html, /Old Request &lt;b&gt;/)
  assert.doesNotMatch(html, /Old Request <b>/)
  assert.match(html, /2 of the 3 sent cases went out without being marked Complete first/)
  assert.doesNotMatch(html, /Heads up/, 'data is current through the last business day')
  assert.deepEqual(summary, { open: 7, dueToday: 1, overdue: 2, waitingToGo: 1, held: 1, sent: 3, pickupsToday: 1, syncedThrough: '2026-12-10', stale: false })
  assert.doesNotMatch(html, /Kind regards|Nadine/, 'no sign-off from the CRM')
})

test('a report on data older than the last business day says so', () => {
  const { html, summary } = buildCaseStatusReportEmail(data({ syncedThrough: '2026-12-08' }))
  assert.equal(summary.stale, true)
  assert.match(html, /Heads up/)
})

test('Monday covers Friday to Sunday', () => {
  assert.equal(previousBusinessDay('2026-12-14'), '2026-12-11')
  assert.equal(previousBusinessDay('2026-12-11'), '2026-12-10')
})

test('it goes to media@ only; a preview goes where it is told and says PREVIEW', async () => {
  const sent = []
  await sendCaseStatusReport(TODAY, { fetch: async () => data(), send: async (m) => sent.push(m) })
  await sendCaseStatusReport(TODAY, { fetch: async () => data(), send: async (m) => sent.push(m), to: ['me@example.com'], test: true })
  assert.deepEqual(sent[0].to, ['media@aimdentallab.com'])
  assert.equal(sent[0].cc, undefined)
  assert.deepEqual(sent[1].to, ['me@example.com'])
  assert.match(sent[1].subject, /^PREVIEW - /)
})

const syncDeps = (over = {}) => {
  const claimed = []
  const released = []
  const reports = []
  return {
    claimed, released, reports,
    deps: {
      today: TODAY,
      appliedDates: async () => new Set(['2026-12-09']),
      sync: async (date) => ({ date, reportsFound: {}, statusChanges: {}, closures: [], skipped: [], invoiceRows: 0, invoiceTotal: null, newCases: 0, problems: [] }),
      claim: async (job, date) => { claimed.push([job, date]); return true },
      release: async (job, date) => released.push([job, date]),
      send: async () => {},
      statusEmailsEnabled: () => false,
      caseStatusReport: async (day) => { reports.push(day); return { subject: 's', summary: {} } },
      ...over,
    },
  }
}

const withEnv = async (env, fn) => {
  const prev = { ...process.env }
  Object.assign(process.env, env)
  try { await fn() } finally { process.env = prev }
}

test('the morning sync sends the report once, after a real sync that applied every day', () => withEnv({ EVIDENT_CRM_SYNC_ENABLED: 'true', EVIDENT_CASE_SYNC_APPLY: 'true' }, async () => {
  const f = syncDeps()
  assert.equal(await runEvidentCrmSyncJob({ deps: f.deps }), 'ran')
  assert.deepEqual(f.reports, [TODAY])
  assert.ok(f.claimed.some(([job, d]) => job === CASE_STATUS_REPORT_JOB && d === TODAY))
}))

test('no report after a dry run or a failed sync', () => withEnv({ EVIDENT_CRM_SYNC_ENABLED: 'true', EVIDENT_CASE_SYNC_APPLY: 'false' }, async () => {
  const dry = syncDeps()
  assert.equal(await runEvidentCrmSyncJob({ deps: dry.deps }), 'dry-run')
  assert.deepEqual(dry.reports, [])
  process.env.EVIDENT_CASE_SYNC_APPLY = 'true'
  const bad = syncDeps({ sync: async () => { throw new Error('Gmail down') } })
  assert.equal(await runEvidentCrmSyncJob({ deps: bad.deps }), 'failed')
  assert.deepEqual(bad.reports, [])
}))

test('a report already sent today is not sent again; a failed send frees the day; it can be switched off', () => withEnv({ EVIDENT_CRM_SYNC_ENABLED: 'true', EVIDENT_CASE_SYNC_APPLY: 'true' }, async () => {
  const again = syncDeps({ claim: async (job) => job !== CASE_STATUS_REPORT_JOB })
  await runEvidentCrmSyncJob({ deps: again.deps })
  assert.deepEqual(again.reports, [])

  const failing = syncDeps({ caseStatusReport: async () => { throw new Error('mail down') } })
  assert.equal(await runEvidentCrmSyncJob({ deps: failing.deps }), 'ran', 'the sync itself still succeeded')
  assert.deepEqual(failing.released, [[CASE_STATUS_REPORT_JOB, TODAY]])

  process.env.CASE_STATUS_REPORT_ENABLED = 'false'
  const off = syncDeps()
  await runEvidentCrmSyncJob({ deps: off.deps })
  assert.deepEqual(off.reports, [])
}))
