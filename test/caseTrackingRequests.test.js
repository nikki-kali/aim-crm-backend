const test = require('node:test')
const assert = require('node:assert/strict')
const {
  addDays, createTrackingRequest, emailOnFile, newCasesEmail, notifyNewCasesForRequests, TRACKING_NOTE,
} = require('../src/services/caseTrackingRequests')
const { evidentTrackingView } = require('../src/services/caseTracking')
const { pickupRequestedEmail, scanReceivedEmail } = require('../src/services/email')

const caseRow = (ref, extra = {}) => ({
  id: `case-${ref}`, evident_case_number: String(ref), evident_customer_code: 'A1129', patient: 'BRIAN, JUSTIN',
  status: 'In Production', evident_status: 'Arrived', booked_on: '2026-12-01', arrived_on: '2026-12-01',
  ship_date: '2026-12-09', tracking_token: null, ...extra,
})

test('a request covers the request day to 7 days after (or after a later pickup date)', async () => {
  assert.equal(addDays('2026-12-28', 7), '2027-01-04')
  const seen = []
  const query = async (sql, params) => { seen.push(params); return { rows: [{ id: 1 }] } }
  await createTrackingRequest({ leadId: 'l1', kind: 'pickup', brand: 'Aim Dental', email: ' Front@X.com ', phone: '718', pickupDate: '2026-12-03', today: '2026-12-01', query })
  assert.deepEqual(seen[0].slice(0, 7), ['l1', 'pickup', 'Aim Dental', 'front@x.com', '718', '2026-12-01', '2026-12-10'])
  await createTrackingRequest({ leadId: 'l2', kind: 'scan', email: 'a@x.com', pickupDate: 'not a date', today: '2026-12-01', query })
  assert.equal(seen[1][6], '2026-12-08')
  assert.equal(await createTrackingRequest({ leadId: 'l3', kind: 'scan', email: '', today: '2026-12-01', query }), null)
})

test('a practice is found by the request\'s email only, never its phone', async () => {
  let sql = ''
  const query = async (s, p) => { sql = s; return { rows: p[0] === 'front@x.com' ? [{ 1: 1 }] : [] } }
  assert.equal(await emailOnFile(' Front@X.com ', query), true)
  assert.equal(await emailOnFile('other@x.com', query), false)
  assert.equal(await emailOnFile('', query), false)
  assert.equal(/phone|mobile/.test(sql), false)
  assert.equal(/phone|mobile/.test(require('fs').readFileSync(require.resolve('../src/services/caseTrackingRequests'), 'utf8').split('const PRACTICE_CODES')[1].split('\n')[0]), false)
})

test('the received emails mention the tracking only when asked to', () => {
  const plain = pickupRequestedEmail({ doctorName: 'Dr. A', brand: 'Aim Dental' })
  assert.equal(plain.includes('tracking code'), false)
  const withNote = pickupRequestedEmail({ doctorName: 'Dr. A', brand: 'Aim Dental', trackingNote: TRACKING_NOTE })
  assert.match(withNote, /tracking code you can enter at/)
  const scan = scanReceivedEmail({ doctorName: 'Dr. A', fileCount: 2, trackingNote: TRACKING_NOTE })
  assert.match(scan, /We've received your scanned case/)
  assert.match(scan, /\(2 files\)/)
  assert.match(scan, /tracking code you can enter at/)
  assert.equal(/sorry|nadine/i.test(scan), false)
})

test('new-case email: each case with its link and typed code; no patient name', () => {
  const cases = [caseRow(10181), caseRow(10182, { evident_status: 'Held' })].map((r, i) => ({
    view: evidentTrackingView(r, [], '2026-12-02'), code: ['K7Q2X9XTM4', 'ABCD12345E'][i],
  }))
  const one = newCasesEmail({ brand: 'Aim Dental', cases: cases.slice(0, 1), unsubscribeUrl: 'https://aimdentallab.com/track-case?c=K7Q2X9XTM4&u=R' })
  assert.equal(one.subject, 'Case 10181: your tracking link and code')
  assert.match(one.html, /K7Q2X-9XTM4/)
  assert.match(one.html, /track-case\?c=K7Q2X9XTM4"/)
  assert.match(one.html, /December 9, 2026/)
  assert.match(one.html, /Stop these emails/)
  assert.equal(one.html.includes('BRIAN'), false)
  const two = newCasesEmail({ brand: 'Kings Highway', cases, unsubscribeUrl: 'x' })
  assert.equal(two.subject, 'Your 2 cases: tracking links and codes')
  assert.match(two.html, /Kings Highway Dental Laboratory/)
  assert.match(two.html, /ABCD1-2345E/)
  assert.match(two.html, /On hold/)
})

function fakeDb(rows) {
  const calls = []
  const query = async (sql, params) => {
    calls.push({ sql, params })
    if (/FROM tracking_requests r/.test(sql)) return { rows }
    if (/^UPDATE cases SET tracking_token/.test(sql)) return { rows: [{ tracking_token: `CODE${params[1].slice(-4)}` }] }
    return { rows: [], rowCount: 1 }
  }
  return { query, calls }
}

const reqRow = (requestId, email, ref, extra) => ({ request_id: requestId, email, brand: 'Aim Dental', request_unsubscribe: 'R'.repeat(22), ...caseRow(ref, extra) })

test('one email per request listing its new cases, then the cases are recorded and signed up', async () => {
  const { query, calls } = fakeDb([reqRow(1, 'a@x.com', 10181), reqRow(1, 'a@x.com', 10182, { tracking_token: 'K7Q2X9XTM4' }), reqRow(2, 'b@y.com', 10190)])
  const sent = []
  const out = await notifyNewCasesForRequests({ send: async (m) => sent.push(m), today: '2026-12-02', query })
  assert.deepEqual(out, { requests: 2, cases: 3, sent: 2, failed: 0 })
  assert.deepEqual(sent.map((m) => [m.to, m.subject]), [['a@x.com', 'Your 2 cases: tracking links and codes'], ['b@y.com', 'Case 10190: your tracking link and code']])
  assert.match(sent[0].html, /K7Q2X-9XTM4/) // an existing code is reused
  const recorded = calls.filter((c) => /^INSERT INTO tracking_request_cases/.test(c.sql)).map((c) => c.params)
  assert.deepEqual(recorded, [[1, 'case-10181'], [1, 'case-10182'], [2, 'case-10190']])
  const subs = calls.filter((c) => /^\s*INSERT INTO case_status_subscriptions/.test(c.sql))
  assert.equal(subs.length, 3)
  assert.deepEqual([subs[0].params[1], subs[0].params[3], subs[0].params[4]], ['a@x.com', 'In Production', 1])
  assert.match(subs[0].sql, /ON CONFLICT \(case_id, email\) DO NOTHING/) // someone who stopped stays stopped
})

test('two requests from one address in the same week: each case is emailed once', async () => {
  const { query } = fakeDb([reqRow(1, 'a@x.com', 10181), reqRow(3, 'a@x.com', 10181), reqRow(3, 'a@x.com', 10185)])
  const sent = []
  const out = await notifyNewCasesForRequests({ send: async (m) => sent.push(m), today: '2026-12-02', query })
  assert.equal(out.cases, 2)
  assert.deepEqual(sent.map((m) => m.subject), ['Case 10181: your tracking link and code', 'Case 10185: your tracking link and code'])
})

test('a failed email records nothing, so it is tried again the next day', async () => {
  const { query, calls } = fakeDb([reqRow(1, 'a@x.com', 10181)])
  const out = await notifyNewCasesForRequests({ send: async () => { throw new Error('quota') }, today: '2026-12-02', query })
  assert.deepEqual(out, { requests: 1, cases: 1, sent: 0, failed: 1 })
  assert.equal(calls.some((c) => /INSERT INTO tracking_request_cases|INSERT INTO case_status_subscriptions/.test(c.sql)), false)
})

test('failed code lookups: past 200, only networks that missed are turned away; cleared after 10 minutes', () => {
  const { tooManyFailedLookups, noteFailedLookup, networkOf, FAILED_LOOKUP_MAX, FAILED_LOOKUP_WINDOW_MS } = require('../src/routes/trackCase').failedLookupCap
  assert.equal(networkOf('203.0.113.77'), '203.0.113')
  assert.equal(networkOf('::ffff:203.0.113.5'), '203.0.113')
  // one /64 however the address is written
  const n = networkOf('2001:db8:1:2:aaaa::1')
  assert.equal(n, '2001:0db8:0001:0002')
  for (const a of ['2001:db8:1:2::9', '2001:0DB8:0001:0002:0:0:0:1', '2001:db8:1:2::5%eth0']) assert.equal(networkOf(a), n, a)
  assert.equal(networkOf('2001:db8::1'), '2001:0db8:0000:0000')
  assert.equal(networkOf('2001:db8:0:0:1::1'), '2001:0db8:0000:0000')
  assert.equal(networkOf('::1'), '0000:0000:0000:0000')
  assert.equal(networkOf('not an address'), 'unknown')
  const t0 = Date.now()
  assert.equal(tooManyFailedLookups('1.1.1.1', t0), false)
  for (let i = 0; i < FAILED_LOOKUP_MAX * 6; i++) noteFailedLookup(`10.${i >> 8}.${i & 255}.9`, t0)
  assert.equal(tooManyFailedLookups('10.0.5.200', t0), true) // same network as a guesser
  assert.equal(tooManyFailedLookups('1.1.1.1', t0), false) // a doctor elsewhere always gets in, however many guesses
  assert.equal(tooManyFailedLookups('10.0.5.200', t0 + FAILED_LOOKUP_WINDOW_MS + 1000), false)
})

// Kings Highway is tracked on its own page, never the Aim site (user, 2026-12-22).
test('KH: requests get only their own brand\'s cases; KH emails link to the KH page in KH colors', async () => {
  const tr = require('../src/services/caseTrackingRequests')
  const cs = require('../src/services/caseStatusEmails')
  let sql = ''
  await tr.findNewCases('2026-12-22', async (s) => { sql = s; return { rows: [] } })
  assert.match(sql, /\(c\.evident_customer_code ILIKE 'KH%'\) = \(r\.brand = 'Kings Highway'\)/)

  const note = tr.trackingNote('Kings Highway')
  assert.match(note, /kh-pickup-scheduler\.vercel\.app\/track-case/)
  assert.doesNotMatch(note, /aimdentallab/)
  assert.match(tr.trackingNote('Aim Dental'), /aimdentallab\.com\/track-case/)

  const view = { caseNumber: '20001', status: 'In Production', onHold: false, history: [], estCompletionDate: null, estimateLabel: 'Estimated', notice: null }
  const kh = tr.newCasesEmail({ brand: 'Kings Highway', cases: [{ view, code: 'ABCDEFGHJK' }], unsubscribeUrl: cs.caseLink('ABCDEFGHJK', 'KH2101') + '&u=x' })
  assert.match(kh.html, /kh-pickup-scheduler\.vercel\.app\/track-case\?c=ABCDEFGHJK/)
  assert.doesNotMatch(kh.html, /aimdentallab/)
  assert.match(kh.html, /#31799b/)

  const st = cs.statusEmail({ view, token: 'ABCDEFGHJK', unsubscribeToken: 'u'.repeat(22), customerCode: 'KH2101' })
  assert.match(st.html, /kh-pickup-scheduler\.vercel\.app\/track-case\?c=ABCDEFGHJK/)
  assert.doesNotMatch(st.html, /aimdentallab|#06babe/)
  assert.match(st.html, /Kings Highway Dental Lab/)
  const aim = cs.statusEmail({ view, token: 'ABCDEFGHJK', unsubscribeToken: 'u'.repeat(22), customerCode: 'A1304', first: true })
  assert.match(aim.html, /aimdentallab\.com\/track-case\?c=ABCDEFGHJK/)
  assert.doesNotMatch(aim.html, /kh-pickup-scheduler/)
})
