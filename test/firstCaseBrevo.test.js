const test = require('node:test')
const assert = require('node:assert/strict')
const fc = require('../src/services/firstCaseBrevo')

test('brand from the account code', () => {
  assert.equal(fc.brandOf('KH2101'), 'KH')
  assert.equal(fc.brandOf('kh3101'), 'KH')
  assert.equal(fc.brandOf('A1304'), 'AIM')
  assert.equal(fc.brandOf('A5101'), 'AIM')
})

test('emails: split, lower-case, de-duplicate, drop our own domains and fax gateways', () => {
  assert.deepEqual(
    fc.cleanEmails(['adlerdentalpc@gmail.com, robertadlerdds@gmail.com', 'ADLERDENTALPC@GMAIL.COM', 'bheiman@khdentallab.com',
      '17188150849@emailyourfax.com', 'not an email', null, 'media@aimdentallab.com; office@genzdentistry.com']),
    ['adlerdentalpc@gmail.com', 'robertadlerdds@gmail.com', 'office@genzdentistry.com'])
})

test('list IDs: main lists default to 4 and 6; first-case lists only when set', () => {
  assert.deepEqual(fc.listIds({}), { AIM: { main: 4, firstCase: null }, KH: { main: 6, firstCase: null } })
  assert.deepEqual(fc.listIds({ BREVO_AIM_FIRST_CASE_LIST_ID: '31', BREVO_KH_FIRST_CASE_LIST_ID: ' 32 ' }),
    { AIM: { main: 4, firstCase: 31 }, KH: { main: 6, firstCase: 32 } })
})

// A fake db: the first-case query returns `accounts`; inserts are recorded.
function fakeDb(accounts) {
  const inserts = []
  const calls = []
  const query = async (sql, params) => {
    calls.push({ sql, params })
    if (/INSERT INTO first_case_brevo/.test(sql)) { inserts.push(params); return { rows: [] } }
    return { rows: accounts }
  }
  return { query, inserts, calls }
}

const acc = (code, emails, extra = {}) => ({ code, first_booked: '2026-12-23', name: `Dr ${code}`, client_emails: emails, evident_emails: [], ...extra })
const env = { BREVO_AIM_FIRST_CASE_LIST_ID: '31', BREVO_KH_FIRST_CASE_LIST_ID: '32' }

test('never looks back past the start date or the window', async () => {
  const db = fakeDb([])
  await fc.pushFirstCases({ today: '2026-12-23', query: db.query, env, add: async () => 'new' })
  assert.deepEqual(db.calls[0].params, ['2026-12-22', '2026-12-23'])
  const db2 = fakeDb([])
  await fc.pushFirstCases({ today: '2027-03-01', query: db2.query, env, add: async () => 'new' })
  assert.deepEqual(db2.calls[0].params, ['2027-02-08', '2027-03-01'])
})

test('adds each email to the brand main + first-case list, then records the account once', async () => {
  const db = fakeDb([acc('A1400', ['a@x.com', 'b@x.com']), acc('KH2500', ['k@y.com'])])
  const added = []
  const r = await fc.pushFirstCases({ today: '2026-12-23', query: db.query, env, add: async (e, ids) => { added.push([e, ids]); return 'new' } })
  assert.deepEqual(added, [['a@x.com', [4, 31]], ['b@x.com', [4, 31]], ['k@y.com', [6, 32]]])
  assert.equal(r.added.length, 2)
  assert.deepEqual(db.inserts.map((p) => [p[0], p[1], p[3], p[4]]), [['A1400', 'AIM', ['a@x.com', 'b@x.com'], [4, 31]], ['KH2500', 'KH', ['k@y.com'], [6, 32]]])
})

test('no email, or no first-case list for the brand: waits, nothing recorded', async () => {
  const db = fakeDb([acc('A1401', []), acc('KH2501', ['k@y.com'])])
  const r = await fc.pushFirstCases({ today: '2026-12-23', query: db.query, env: { BREVO_AIM_FIRST_CASE_LIST_ID: '31' }, add: async () => assert.fail('should not add') })
  assert.deepEqual(r.waiting.map((w) => [w.code, w.why]), [['A1401', 'no email on file'], ['KH2501', 'no KH first-case list set yet']])
  assert.equal(db.inserts.length, 0)
})

test('dry run adds and records nothing', async () => {
  const db = fakeDb([acc('A1402', ['a@x.com'])])
  const r = await fc.pushFirstCases({ today: '2026-12-23', apply: false, query: db.query, env, add: async () => assert.fail('should not add') })
  assert.equal(r.added[0].outcome, 'would add')
  assert.equal(db.inserts.length, 0)
})

test('a refused key stops the run and records nothing', async () => {
  const db = fakeDb([acc('A1403', ['a@x.com']), acc('A1404', ['b@x.com'])])
  let n = 0
  const r = await fc.pushFirstCases({ today: '2026-12-23', query: db.query, env,
    add: async () => { n++; const e = new Error('Brevo 401: Key not found'); e.status = 401; throw e } })
  assert.equal(n, 1)
  assert.equal(r.failed.length, 1)
  assert.equal(db.inserts.length, 0)
  const note = fc.buildSummaryEmail(r, '2026-12-23')
  assert.match(note.subject, /1 not added \(Brevo key or IP refused\)/)
})

test('one bad address fails that account only; the next one still goes', async () => {
  const db = fakeDb([acc('A1405', ['bad@x.com']), acc('A1406', ['ok@x.com'])])
  const r = await fc.pushFirstCases({ today: '2026-12-23', query: db.query, env,
    add: async (e) => { if (e === 'bad@x.com') { const err = new Error('Brevo 400: Invalid email address'); err.status = 400; throw err } return 'existing' } })
  assert.deepEqual(r.failed.map((f) => f.code), ['A1405'])
  assert.deepEqual(r.added.map((a) => [a.code, a.outcome]), [['A1406', 'ok@x.com (existing)']])
})

test('summary email only when something was added or failed', () => {
  assert.equal(fc.buildSummaryEmail({ added: [], failed: [], waiting: [{ code: 'A1', why: 'no email on file' }] }, '2026-12-23'), null)
  const note = fc.buildSummaryEmail({ added: [{ code: 'A1400', name: 'Dr <b>', firstBooked: '2026-12-23', outcome: 'a@x.com (new)' }], failed: [], waiting: [] }, '2026-12-23')
  assert.equal(note.subject, 'First-case Brevo sync: 1 added (2026-12-23)')
  assert.match(note.html, /Dr &lt;b&gt;/)
})

test('addToBrevo sends only email + listIds with updateEnabled, and reads 201/204', async () => {
  let sent
  const fetchImpl = async (url, opts) => { sent = { url, opts }; return { ok: true, status: 204, json: async () => ({}) } }
  assert.equal(await fc.addToBrevo('a@x.com', [4, 31], { fetchImpl, apiKey: 'k' }), 'existing')
  assert.equal(sent.url, 'https://api.brevo.com/v3/contacts')
  assert.deepEqual(JSON.parse(sent.opts.body), { email: 'a@x.com', listIds: [4, 31], updateEnabled: true })
  assert.equal(sent.opts.headers['api-key'], 'k')
})
