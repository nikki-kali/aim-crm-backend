const test = require('node:test')
const assert = require('node:assert/strict')
const s = require('../../src/services/salesRepDailyReport')
const { groupDoctors, buildYoelFollowupEmail, sendYoelFollowup, FOLLOWUP_RECIPIENTS } = require('../../src/services/yoelDoctorFollowup')
const { runYoelDoctorFollowupJob, previousBusinessDay } = require('../../src/jobs/yoelDoctorFollowup')

const YOEL = 'yoel@khdentallab.com'
const AS_OF = '2026-12-07'
const doctors = [
  { name: 'DR. ACTIVE', code: 'KH1', lastCase: '2026-12-04', casesMtd: 3, valueMtd: 450 },
  { name: 'DR. FIRST', code: 'KH4', lastCase: '2026-12-01', casesMtd: 1, valueMtd: 90 }, // the 1st counts
  { name: 'DR. EDGE', code: 'KH2', lastCase: '2026-11-30', casesMtd: 0, valueMtd: 0 }, // last month: not this month
  { name: 'DR. QUIET', code: 'KH3', lastCase: '2026-09-01', casesMtd: 0, valueMtd: 0 },
  { name: 'DR. <NONE>', code: null, lastCase: null, casesMtd: 0, valueMtd: 0 },
]

test("Yoel gets Frederick's doctors-only report, as recipient, previewed but not yet sent on its own", () => {
  assert.deepEqual(s.DOCTORS_ONLY_REPS[YOEL], { key: 'yoel', firstName: 'Yoel', monthTarget: 8, weekTarget: 2, newDoctorsKey: 'yoelNewDoctors', autoSend: false })
  assert.ok(s.DAILY_REPORT_SEND_EMAILS.includes(YOEL))
  assert.ok(!s.DAILY_REPORT_AUTO_SEND_EMAILS.includes(YOEL))
  assert.deepEqual(s.DAILY_REPORT_AUTO_SEND_EMAILS, ['williama@aimdentallab.com', 'frederick@aimdentallab.com'])
})

test('doctors split into doing business (a case booked this month, Ben 2026-12-08), not sending, and no case yet', () => {
  const g = groupDoctors(doctors, AS_OF)
  assert.deepEqual(g.active.map((d) => d.name), ['DR. ACTIVE', 'DR. FIRST'])
  assert.deepEqual(g.quiet.map((d) => [d.name, d.daysSince]), [['DR. EDGE', 7], ['DR. QUIET', 97]])
  assert.deepEqual(g.never.map((d) => d.name), ['DR. <NONE>'])
})

test('the email shows the counts and each group, and escapes names', () => {
  const { subject, html, counts } = buildYoelFollowupEmail(doctors, AS_OF)
  assert.equal(subject, "Yoel's Doctors: Who's Sending Cases - Monday, December 7, 2026")
  assert.deepEqual(counts, { total: 5, active: 2, quiet: 2, never: 1 })
  assert.match(html, /<b>2 of 5<\/b> doctors sent a case in December so far/)
  assert.match(html, /December to date/)
  assert.ok(!/30 days/.test(html))
  assert.match(html, /\$450/)
  assert.match(html, /DR\. &lt;NONE&gt;/)
  assert.ok(!html.includes('DR. <NONE>'))
})

test('the real send goes to Ben, cc Yoel and Elizabeth, bcc media@; a preview only to whoever is given', async () => {
  const sent = []
  const send = async (m) => { sent.push(m) }
  const fetch = async () => doctors
  await sendYoelFollowup(AS_OF, { fetch, send })
  assert.deepEqual([sent[0].to, sent[0].cc, sent[0].bcc], [FOLLOWUP_RECIPIENTS.to, FOLLOWUP_RECIPIENTS.cc, FOLLOWUP_RECIPIENTS.bcc])
  assert.deepEqual(FOLLOWUP_RECIPIENTS, { to: ['ben@aimdentallab.com'], cc: ['yoel@khdentallab.com', 'execassistant@aimdentallab.com'], bcc: ['media@aimdentallab.com'] })
  await sendYoelFollowup(AS_OF, { fetch, send, to: ['me@example.com'], test: true })
  assert.deepEqual(sent[1].to, ['me@example.com'])
  assert.equal('cc' in sent[1] || 'bcc' in sent[1], false)
  assert.match(sent[1].subject, /^PREVIEW - /)
})

test('no doctors assigned to Yoel: nothing is sent', async () => {
  const sent = []
  const r = await sendYoelFollowup(AS_OF, { fetch: async () => [], send: async (m) => sent.push(m) })
  assert.equal(r.sent, false)
  assert.equal(sent.length, 0)
})

test('the follow-up covers the business day before (Monday covers Friday)', () => {
  assert.equal(previousBusinessDay('2026-12-07'), '2026-12-04')
  assert.equal(previousBusinessDay('2026-12-09'), '2026-12-08')
})

function jobDeps(sendResult = { sent: true, subject: 's', counts: {} }) {
  const calls = { claims: [], released: [], sends: [], alerts: [] }
  return {
    calls,
    claim: async (job, day) => { calls.claims.push([job, day]); return true },
    release: async (job, day) => { calls.released.push([job, day]) },
    send: async (asOf) => { calls.sends.push(asOf); if (sendResult instanceof Error) throw sendResult; return sendResult },
    alertApprover: async (t) => { calls.alerts.push(t) },
  }
}

test('the job sends only on Monday, Wednesday and Friday (New York)', async () => {
  for (const [day, expected] of [['2026-12-07', 'sent'], ['2026-12-08', 'not-a-send-day'], ['2026-12-09', 'sent'], ['2026-12-11', 'sent'], ['2026-12-12', 'not-a-send-day']]) {
    const d = jobDeps()
    assert.equal(await runYoelDoctorFollowupJob({ today: day, ...d }), expected, day)
  }
  const d = jobDeps()
  await runYoelDoctorFollowupJob({ today: '2026-12-07', ...d })
  assert.deepEqual(d.calls.sends, ['2026-12-04'])
  assert.deepEqual(d.calls.claims, [['yoel-doctor-followup', '2026-12-07']])
})

test('a skipped or failed send frees the day and tells the approver', async () => {
  const skipped = jobDeps({ sent: false, reason: 'Yoel has no doctors in the CRM yet' })
  assert.equal(await runYoelDoctorFollowupJob({ today: '2026-12-09', ...skipped }), 'not-sent')
  assert.deepEqual(skipped.calls.released, [['yoel-doctor-followup', '2026-12-09']])
  assert.match(skipped.calls.alerts[0], /no doctors/)
  const failed = jobDeps(new Error('smtp down'))
  assert.equal(await runYoelDoctorFollowupJob({ today: '2026-12-09', ...failed }), 'failed')
  assert.equal(failed.calls.released.length, 1)
  assert.match(failed.calls.alerts[0], /smtp down/)
})

test('already sent today: no second send', async () => {
  const d = jobDeps()
  d.claim = async () => false
  assert.equal(await runYoelDoctorFollowupJob({ today: '2026-12-09', ...d }), 'already-ran')
  assert.equal(d.calls.sends.length, 0)
})

test('the last case date comes back as the plain date from SQL, never shifted a day', async () => {
  const { fetchYoelDoctorActivity } = require('../../src/services/yoelDoctorFollowup')
  let sql = ''
  const rows = await fetchYoelDoctorActivity('2026-12-07', async (q) => { sql = q; return { rows: [{ name: 'DR.  PATEL', code: 'KH2193', last_case: '2026-12-03', cases_mtd: '14', value_mtd: '1360' }] } })
  assert.match(sql, /MAX\(d\.day\)::text AS last_case/)
  assert.match(sql, /date_trunc\('month', \$2::date\)/)
  assert.deepEqual(rows, [{ name: 'DR. PATEL', code: 'KH2193', lastCase: '2026-12-03', casesMtd: 14, valueMtd: 1360 }])
})

test('Harbor Dental is one row covering its three Evident accounts, as on the leadership dashboard', async () => {
  const { fetchYoelDoctorActivity } = require('../../src/services/yoelDoctorFollowup')
  let sql = ''
  let params = []
  await fetchYoelDoctorActivity('2026-12-10', async (q, p) => { sql = q; params = p; return { rows: [] } })
  // Member codes, office key and office name, in the dashboard's order.
  assert.deepEqual(params[2], ['KH2291', 'KH2217', 'KH2290'])
  assert.deepEqual(params[3], ['KH2291', 'KH2291', 'KH2291'])
  assert.equal(params[4][0], 'Harbor Dental (Dr. Tran, Dr. Husney, main account)')
  // Cases match any of the office's codes, not only the ones filed under Yoel.
  assert.match(sql, /c\.evident_customer_code = ANY\(a\.codes\)/)
  assert.match(sql, /ARRAY\(SELECT o\.code FROM office o WHERE o\.office = a0\.acct ORDER BY o\.ord\)/)
})

test("Yoel's count: Evident's own email first, then the CRM, and Frederick's never uses the CRM", async () => {
  const report = { current: [{ name: 'E' }], previous: [], source: 'report' }
  const crm = { current: [{ name: 'C' }], previous: [], source: 'crm' }
  const zero = { current: [], previous: [], source: 'noBookings' }
  const pick = (extras, fromCrm, key = 'yoelNewDoctors') => s.doctorsOnlyNewDoctors('2026-12-11', key, {
    dayFor: async () => { if (extras instanceof Error) throw extras; return { extras } },
    fromCrm: async () => fromCrm,
  })
  assert.equal(await pick({ yoelNewDoctors: report }, crm), report)
  assert.equal(await pick({ yoelNewDoctors: null }, crm), crm)
  assert.equal(await pick({ yoelNewDoctors: zero }, crm), crm)
  assert.equal(await pick({ yoelNewDoctors: zero }, null), zero)
  assert.equal(await pick(new Error('gmail down'), crm), crm)
  assert.equal(await pick({ fredNewDoctors: null }, crm, 'fredNewDoctors'), null)
})
