const test = require('node:test')
const assert = require('node:assert/strict')
const { groupLeads, buildLeadsReportEmail, sendFrederickLeadsReport, fetchRepLeads, LEADS_REPORT_RECIPIENTS } = require('../src/services/repLeadsReport')
const { runFrederickLeadsReportJob } = require('../src/jobs/frederickLeadsReport')

const AS_OF = '2026-12-11'
const lead = (o) => ({ name: 'X', practice: null, code: null, status: 'Lead', lastContact: null, lastCase: null, casesMtd: 0, valueMtd: 0, ...o })
const LEADS = [
  lead({ name: 'Dr. Active', practice: 'Smile & Co', code: 'A5101', status: 'Won', lastCase: '2026-12-10', casesMtd: 2, valueMtd: 300 }),
  lead({ name: 'Dr. Quiet', code: 'A5102', status: 'Won', lastCase: '2026-11-30' }),
  lead({ name: 'Dr. <New>', status: 'Contacted', lastContact: '2026-12-08' }),
  lead({ name: 'Dr. Waiting', code: 'A5103', status: 'Won – waiting for first case' }),
  lead({ name: 'Dr. Lost', status: 'Lost' }),
]

test('leads split into sending this month, sent before, no case yet and lost', () => {
  const g = groupLeads(LEADS, AS_OF)
  assert.deepEqual(g.active.map((d) => d.name), ['Dr. Active'])
  assert.deepEqual(g.quiet.map((d) => [d.name, d.daysSince]), [['Dr. Quiet', 11]])
  assert.deepEqual(g.working.map((d) => d.name), ['Dr. Waiting', 'Dr. <New>'])
  assert.deepEqual(g.lost.map((d) => d.name), ['Dr. Lost'])
})

test('a lead marked Lost that sends cases counts as sending', () => {
  assert.equal(groupLeads([lead({ status: 'Lost', lastCase: '2026-12-02', casesMtd: 1 })], AS_OF).active.length, 1)
})

test('the email has the headline, every lead, its status, and escapes names', () => {
  const { subject, html, counts } = buildLeadsReportEmail('Frederick', LEADS, AS_OF)
  assert.equal(subject, "Frederick's Leads: Who's Sending Cases - Friday, December 11, 2026")
  assert.deepEqual(counts, { total: 5, active: 1, quiet: 1, working: 2, lost: 1 })
  assert.match(html, /<b>1 of 5<\/b> leads sent a case in December so far/)
  assert.match(html, /Smile &amp; Co/)
  assert.match(html, /Dr\. &lt;New&gt;/)
  assert.ok(!html.includes('Dr. <New>'))
  assert.match(html, /Won – waiting for first case/)
  assert.match(html, /\$300/)
  assert.doesNotMatch(html, /undefined|NaN|null/)
})

test('goes to Frederick, bcc media@; a preview goes only to whoever is given', async () => {
  const sent = []
  const opts = { fetch: async () => LEADS, send: async (m) => { sent.push(m) } }
  await sendFrederickLeadsReport(AS_OF, opts)
  assert.deepEqual(LEADS_REPORT_RECIPIENTS, { to: ['frederick@aimdentallab.com'], bcc: ['media@aimdentallab.com'] })
  assert.deepEqual([sent[0].to, sent[0].cc, sent[0].bcc], [['frederick@aimdentallab.com'], undefined, ['media@aimdentallab.com']])
  await sendFrederickLeadsReport(AS_OF, { ...opts, to: ['me@example.com'], test: true })
  assert.deepEqual([sent[1].to, sent[1].bcc], [['me@example.com'], undefined])
  assert.match(sent[1].subject, /^PREVIEW - /)
})

test('no leads in the CRM: nothing is sent', async () => {
  const sent = []
  const r = await sendFrederickLeadsReport(AS_OF, { fetch: async () => [], send: async (m) => sent.push(m) })
  assert.equal(r.sent, false)
  assert.equal(sent.length, 0)
})

test('rows come back as plain values, with the Won status shown as waiting until a case books', async () => {
  let params
  const rows = await fetchRepLeads('frederick@aimdentallab.com', AS_OF, async (q, p) => { params = p; return { rows: [
    { name: 'Dr.  A', practice: 'Dr. A', code: 'A5101', status: 'Won', won_confirmed_at: null, last_contact: null, last_case: null, cases_mtd: '0', value_mtd: '0' },
    { name: 'CLIENT B', practice: null, code: 'A5102', status: null, won_confirmed_at: null, last_contact: null, last_case: '2026-12-02', cases_mtd: '1', value_mtd: '90.5' },
  ] } })
  assert.deepEqual(params, ['frederick@aimdentallab.com', AS_OF])
  assert.deepEqual(rows[0], { name: 'Dr. A', practice: null, code: 'A5101', status: 'Won – waiting for first case', lastContact: null, lastCase: null, casesMtd: 0, valueMtd: 0 })
  assert.deepEqual([rows[1].status, rows[1].lastCase, rows[1].casesMtd, rows[1].valueMtd], ['Client', '2026-12-02', 1, 90.5])
})

function jobDeps(result = { sent: true, subject: 's', counts: {} }) {
  const calls = { claims: [], released: [], sends: [], alerts: [] }
  return {
    calls,
    approved: true,
    claim: async (job, day) => { calls.claims.push([job, day]); return true },
    release: async (job, day) => { calls.released.push([job, day]) },
    send: async (asOf) => { calls.sends.push(asOf); if (result instanceof Error) throw result; return result },
    alertApprover: async (t) => { calls.alerts.push(t) },
  }
}

test('the job runs Monday, Wednesday and Friday, as of the business day before, once a day', async () => {
  for (const [today, expected] of [['2026-12-14', 'sent'], ['2026-12-15', 'not-a-send-day'], ['2026-12-19', 'not-a-send-day']]) {
    assert.equal(await runFrederickLeadsReportJob({ today, ...jobDeps() }), expected, today)
  }
  const d = jobDeps()
  await runFrederickLeadsReportJob({ today: '2026-12-14', ...d })
  assert.deepEqual([d.calls.sends, d.calls.claims], [['2026-12-11'], [['frederick-leads-report', '2026-12-14']]])
  const again = jobDeps()
  again.claim = async () => false
  assert.equal(await runFrederickLeadsReportJob({ today: '2026-12-14', ...again }), 'already-ran')
  assert.equal(again.calls.sends.length, 0)
})

test('no leads yet is quiet; a failure frees the day and tells the approver', async () => {
  const none = jobDeps({ sent: false, reason: 'no leads' })
  assert.equal(await runFrederickLeadsReportJob({ today: '2026-12-14', ...none }), 'not-sent')
  assert.deepEqual([none.calls.released.length, none.calls.alerts.length], [1, 0])
  const failed = jobDeps(new Error('smtp down'))
  assert.equal(await runFrederickLeadsReportJob({ today: '2026-12-14', ...failed }), 'failed')
  assert.equal(failed.calls.released.length, 1)
  assert.match(failed.calls.alerts[0], /smtp down/)
})

test('on hold until Elizabeth approves: the timer sends nothing and uses up nothing', async () => {
  const d = { ...jobDeps(), approved: false }
  assert.equal(await runFrederickLeadsReportJob({ today: '2026-12-16', ...d }), 'awaiting-approval')
  assert.deepEqual([d.calls.sends.length, d.calls.claims.length, d.calls.alerts.length], [0, 0, 0])
})

test('the hold is on by default', async () => {
  const { approved, ...d } = jobDeps()
  assert.equal(await runFrederickLeadsReportJob({ today: '2026-12-16', ...d }), 'awaiting-approval')
  assert.equal(d.calls.sends.length, 0)
})
