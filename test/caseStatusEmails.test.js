const test = require('node:test')
const assert = require('node:assert/strict')
const {
  patientInitials, evidentTrackingView, stateKey, linkExpired, newTrackingToken, isTrackingToken,
  normalizeTrackingCode, formatTrackingCode,
} = require('../src/services/caseTracking')
const { statusEmail, subjectFor, notifyCaseSubscribers, subscribe, unsubscribe } = require('../src/services/caseStatusEmails')
const { runEvidentCrmSyncJob } = require('../src/jobs/evidentCrmSync')

const base = {
  id: 'c1', evident_case_number: '10060', evident_customer_code: 'A1129', patient: 'BRIAN, JUSTIN',
  status: 'In Production', evident_status: 'Arrived', booked_on: '2026-11-25', arrived_on: '2026-11-25',
  ship_date: '2026-12-09', tracking_token: 'AAAAAAAAAAAAAAAAAAAAAA',
}

test('patient initials only, never the name', () => {
  assert.equal(patientInitials('BRIAN, JUSTIN'), 'B.J.')
  assert.equal(patientInitials('mary ann smith jones'), 'M.A.S.')
  assert.equal(patientInitials(''), null)
  const v = evidentTrackingView(base, [], '2026-11-28')
  assert.equal(v.patientInitials, 'B.J.')
  assert.equal(JSON.stringify(v).includes('BRIAN'), false)
})

test('notices: hold, cancelled, closed; none while in production', () => {
  assert.equal(evidentTrackingView(base, [], '2026-11-28').notice, null)
  assert.match(evidentTrackingView({ ...base, evident_status: 'Held' }, [], '2026-11-28').notice, /on hold/)
  assert.match(evidentTrackingView({ ...base, evident_status: 'Cancelled' }, [], '2026-11-28').notice, /cancelled/)
  assert.match(evidentTrackingView({ ...base, evident_status: 'Closed' }, [], '2026-11-28').notice, /closed/)
})

test('state key changes on a new step and on hold', () => {
  const v = evidentTrackingView(base, [], '2026-11-28')
  assert.equal(stateKey(v), 'In Production')
  assert.equal(stateKey(evidentTrackingView({ ...base, evident_status: 'Held' }, [], '2026-11-28')), 'In Production|hold')
})

test('tracking codes: 10 typeable characters, read the way people type them', () => {
  const a = newTrackingToken()
  assert.match(a, /^[0-9A-HJKMNP-TV-Z]{10}$/)
  assert.equal(isTrackingToken(a), true)
  assert.notEqual(a, newTrackingToken())
  assert.equal(formatTrackingCode('K7Q2X9XTM4'), 'K7Q2X-9XTM4')
  for (const typed of ['K7Q2X-9XTM4', ' k7q2x 9xtm4 ', 'k7q2x9xtm4']) assert.equal(normalizeTrackingCode(typed), 'K7Q2X9XTM4', typed)
  assert.equal(normalizeTrackingCode('O1IL0-00000'), '0111000000') // O reads as 0, I and L as 1
  assert.equal(normalizeTrackingCode('AAAAAAAAAAAAAAAAAAAAAA'), 'AAAAAAAAAAAAAAAAAAAAAA') // older long links still work
  for (const bad of ['10060', '', null, 'K7Q2-9XTM', 'K7Q2X-9XTM', 'K7Q2X-9XTM44', 'K7Q2X-9XU!4', 'x'.repeat(23)]) assert.equal(normalizeTrackingCode(bad), null, String(bad))
  assert.equal(formatTrackingCode('AAAAAAAAAAAAAAAAAAAAAA'), null)
})

test('a closed case link works for 60 days after shipping; open cases never expire', () => {
  const sent = { ...base, evident_status: 'Sent', ship_date: '2026-10-01' }
  const v = evidentTrackingView(sent, [], '2026-11-30')
  assert.equal(linkExpired(sent, v, '2026-11-30'), false)
  assert.equal(linkExpired(sent, v, '2026-12-01'), true)
  const open = { ...base, ship_date: '2026-01-01' }
  assert.equal(linkExpired(open, evidentTrackingView(open, [], '2026-11-30'), '2026-11-30'), false)
})

test('status email: link, estimate, notice, unsubscribe; no patient name', () => {
  const v = evidentTrackingView({ ...base, evident_status: 'Held' }, [], '2026-11-28')
  const { subject, html } = statusEmail({ view: v, token: base.tracking_token, unsubscribeToken: 'BBBBBBBBBBBBBBBBBBBBBB', customerCode: 'A1129' })
  assert.equal(subject, 'Case 10060 is on hold')
  assert.match(html, /track-case\?c=AAAAAAAAAAAAAAAAAAAAAA"/)
  assert.match(html, /track-case\?c=AAAAAAAAAAAAAAAAAAAAAA&amp;u=BBBBBBBBBBBBBBBBBBBBBB/)
  assert.match(html, /On hold/)
  assert.equal(html.includes('December 9, 2026'), false) // no estimate while on hold
  assert.match(html, /AIM Dental Laboratory/)
  assert.equal(html.includes('BRIAN'), false)
  assert.equal(/sorry|thank you!|nadine/i.test(html), false)
  const kh = statusEmail({ view: v, token: base.tracking_token, unsubscribeToken: 'B'.repeat(22), customerCode: 'KH2237' })
  assert.match(kh.html, /Kings Highway Dental Lab/)
})

test('subjects per step', () => {
  const at = (evident_status) => subjectFor(evidentTrackingView({ ...base, evident_status }, [], '2026-11-28'))
  assert.equal(at('Arrived'), 'Case 10060: In Production')
  assert.equal(at('Complete'), 'Case 10060 is ready to ship')
  assert.equal(at('Sent'), 'Case 10060 has shipped')
})

function fakeDb(rows) {
  const calls = []
  const query = async (sql, params) => {
    calls.push({ sql, params })
    if (/^\s*SELECT s\.id/.test(sql)) return { rows }
    return { rows: [], rowCount: 1 }
  }
  return { query, calls }
}

test('notifier emails only subscriptions whose state changed, then records the new state', async () => {
  const rows = [
    { ...base, sub_id: 1, email: 'a@x.com', unsubscribe_token: 'U'.repeat(22), last_state: 'In Production' },
    { ...base, sub_id: 2, email: 'b@x.com', unsubscribe_token: 'V'.repeat(22), last_state: 'In Production', evident_status: 'Complete' },
    { ...base, sub_id: 3, email: 'c@x.com', unsubscribe_token: 'W'.repeat(22), last_state: 'In Production', evident_status: 'Sent', ship_date: '2026-01-01' },
  ]
  const { query, calls } = fakeDb(rows)
  const sent = []
  const out = await notifyCaseSubscribers({ send: async (m) => sent.push(m), today: '2026-11-30', query })
  assert.deepEqual(out, { checked: 3, sent: 1, failed: 0 })
  assert.deepEqual(sent.map((m) => [m.to, m.subject]), [['b@x.com', 'Case 10060 is ready to ship']])
  const upd = calls.find((c) => /^UPDATE case_status_subscriptions SET last_state/.test(c.sql))
  assert.deepEqual(upd.params, ['Ready to Ship', 2])
})

test('a failed email keeps the old state so it is tried again', async () => {
  const rows = [{ ...base, sub_id: 9, email: 'a@x.com', unsubscribe_token: 'U'.repeat(22), last_state: 'Case Received' }]
  const { query, calls } = fakeDb(rows)
  const out = await notifyCaseSubscribers({ send: async () => { throw new Error('quota') }, today: '2026-11-30', query })
  assert.deepEqual(out, { checked: 1, sent: 0, failed: 1 })
  assert.equal(calls.some((c) => /SET last_state/.test(c.sql)), false)
})

test('subscribe sends the confirmation once; a repeat sign-up sends nothing', async () => {
  const view = evidentTrackingView(base, [], '2026-11-28')
  const sent = []
  const send = async (m) => sent.push(m)
  const first = await subscribe({ caseRow: base, view, email: ' Front@X.com ', send, query: async () => ({ rows: [{ unsubscribe_token: 'U'.repeat(22) }] }) })
  assert.equal(first, 'subscribed')
  assert.equal(sent[0].to, 'front@x.com')
  assert.equal(sent[0].subject, 'Updates on case 10060')
  const again = await subscribe({ caseRow: base, view, email: 'front@x.com', send, query: async () => ({ rows: [] }) })
  assert.equal(again, 'already')
  assert.equal(sent.length, 1)
})

test('unsubscribe ignores malformed codes', async () => {
  let ran = false
  assert.equal(await unsubscribe('nope', async () => { ran = true; return { rowCount: 1 } }), false)
  assert.equal(ran, false)
  assert.equal(await unsubscribe('U'.repeat(22), async () => ({ rowCount: 1 })), true)
})

test('a request\'s stop link stops the request and every case email it started', async () => {
  const calls = []
  const query = async (sql, params) => {
    calls.push({ sql, params })
    if (/^UPDATE case_status_subscriptions SET unsubscribed_at = COALESCE\(unsubscribed_at, NOW\(\)\) WHERE unsubscribe_token/.test(sql)) return { rowCount: 0, rows: [] }
    if (/^UPDATE tracking_requests/.test(sql)) return { rowCount: 1, rows: [{ id: 7 }] }
    return { rowCount: 3, rows: [] }
  }
  assert.equal(await unsubscribe('R'.repeat(22), query), true)
  assert.deepEqual(calls.at(-1).params, [7])
  assert.match(calls.at(-1).sql, /WHERE request_id = \$1/)
  const none = async (sql) => ({ rowCount: 0, rows: [] })
  assert.equal(await unsubscribe('Z'.repeat(22), none), false)
})

test('status emails show the tracking code and say where the request came from', () => {
  const v = evidentTrackingView(base, [], '2026-11-28')
  const { html } = statusEmail({ view: v, token: 'K7Q2X9XTM4', unsubscribeToken: 'B'.repeat(22), customerCode: 'A1129', fromRequest: true })
  assert.match(html, /Tracking code: <strong[^>]*>K7Q2X-9XTM4</)
  assert.match(html, /track-case\?c=K7Q2X9XTM4"/)
  assert.match(html, /You sent us this case through our website/)
})

test('the sync job emails doctors only after a real, successful sync with emails on', async () => {
  process.env.EVIDENT_CRM_SYNC_ENABLED = 'true'
  const run = async (apply, emailsOn, syncFails = false) => {
    process.env.EVIDENT_CASE_SYNC_APPLY = apply ? 'true' : 'false'
    let notified = 0
    await runEvidentCrmSyncJob({
      force: true,
      deps: {
        today: '2026-12-02',
        appliedDates: async () => new Set(['2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30']),
        sync: async (date) => { if (syncFails) throw new Error('x'); return { date, reportsFound: {}, statusChanges: {}, closures: [], skipped: [], invoiceRows: 0, invoiceTotal: null, newCases: 0, problems: [] } },
        claim: async () => true, release: async () => {}, send: async () => {},
        notifyNew: async () => { notified += 10; return {} },
        notify: async () => { notified++; return {} },
        statusEmailsEnabled: () => emailsOn,
        caseStatusReport: async () => ({ subject: 'x', summary: {} }),
      },
    })
    return notified
  }
  assert.equal(await run(true, true), 11) // new-case emails and status emails both ran
  assert.equal(await run(false, true), 0)
  assert.equal(await run(true, false), 0)
  assert.equal(await run(true, true, true), 0)
  delete process.env.EVIDENT_CRM_SYNC_ENABLED
  delete process.env.EVIDENT_CASE_SYNC_APPLY
})
