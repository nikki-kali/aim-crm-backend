// HTTP-level tests for /api/rep with the database, email and account
// numbering stubbed out, so nothing real is written or sent.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const express = require('express')
const jwt = require('jsonwebtoken')
process.env.JWT_SECRET = 'rep-route-test-secret'

const REP = { id: 'rep-1', email: 'williama@aimdentallab.com', name: 'William Alexander', role: 'sales_rep' }
const OTHER_REP = { id: 'rep-2', email: 'yoel@khdentallab.com', name: 'Yoel', role: 'sales_rep' }
const ADMIN = { id: 'admin-1', email: 'media@aimdentallab.com', name: 'Media', role: 'admin' }
const STAFF = { id: 'staff-1', email: 'melai.rom@gmail.com', name: 'Melanie', role: 'staff' }
// Usher shares Yoel's leads (utils/roles.js SHARES_LEADS_OF, real user ids).
const YOEL = { id: 'c8bcf9be-2ebf-4d32-8233-2fb990a912b1', email: 'yoel@khdentallab.com', name: 'Yoel Klein', role: 'sales_rep' }
const USHER = { id: '3890f34f-d75b-46bc-9c58-e4a1ba7b1a8d', email: 'ushyklein8@gmail.com', name: 'Usher Klein', role: 'sales_rep' }
const token = (u) => jwt.sign(u, process.env.JWT_SECRET)

// ── in-memory state ─────────────────────────────────────────────────────────
const state = {
  leads: [], activities: [], emails: [], assignCalls: [], convertCalls: [], txLog: [],
  clients: [], cases: [], invoices: [], latestShipped: [], extra: {},
  assignResult: { code: 'A3101', reason: 'assigned' },
}
function reset() {
  Object.assign(state, {
    leads: [], activities: [], emails: [], assignCalls: [], convertCalls: [], txLog: [],
    clients: [], cases: [], invoices: [], latestShipped: [], extra: {},
    assignResult: { code: 'A3101', reason: 'assigned' },
  })
}

function insertCols(sql) {
  return sql.match(/INSERT INTO \w+\s*\(([^)]*)\)/i)[1].split(',').map((s) => s.trim())
}

// Shared fake for pool.query and the transaction client's query. Each
// handler matches the SQL the route issues; anything unknown returns no rows.
async function fakeQuery(sql, params = [], who = 'pool') {
  state.txLog.push({ who, sql: sql.trim().split(/\s+/).slice(0, 3).join(' ') })
  if (/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql)) return { rows: [] }
  if (state.extra.handler) {
    const r = await state.extra.handler(sql, params)
    if (r) return r
  }
  if (/^\s*INSERT INTO leads/i.test(sql)) {
    const lead = { id: `lead-${state.leads.length + 1}`, evident_customer_code: null, won_marked_at: null, won_confirmed_at: null, converted_to_client_id: null, is_archived: false }
    insertCols(sql).forEach((c, i) => { lead[c] = params[i] })
    state.leads.push(lead)
    return { rows: [{ ...lead }] }
  }
  if (/^\s*INSERT INTO activities/i.test(sql)) {
    const a = {}
    insertCols(sql).forEach((c, i) => { a[c] = params[i] })
    state.activities.push(a)
    return { rows: [a] }
  }
  if (/FROM leads WHERE id = \$1 AND assigned_to = \$2/i.test(sql) && !/FOR UPDATE/.test(sql)) {
    const l = state.leads.find((x) => x.id === params[0] && x.assigned_to === params[1])
    return { rows: l ? [{ ...l }] : [] }
  }
  if (/FROM leads/i.test(sql) && /FOR UPDATE/i.test(sql)) {
    const l = state.leads.find((x) => x.id === params[0] && x.assigned_to === params[1])
    return { rows: l ? [{ ...l }] : [] }
  }
  if (/^\s*UPDATE leads SET status/i.test(sql)) {
    const l = state.leads.find((x) => x.id === params[1])
    l.status = params[0]
    if (/won_marked_at/.test(sql)) l.won_marked_at = params[0] === 'Won' ? (l.won_marked_at || 'now') : null
    if (/last_contacted_at/.test(sql) && params[2] === true) l.last_contacted_at = 'now'
    return { rows: [{ ...l }] }
  }
  if (/FROM leads/i.test(sql) && /evident_customer_code/.test(sql) && /WHERE id = \$1/.test(sql)) {
    const l = state.leads.find((x) => x.id === params[0])
    return { rows: l ? [{ ...l }] : [] }
  }
  if (/FROM leads/i.test(sql) && /assigned_to = \$1/i.test(sql)) {
    return { rows: state.leads.filter((l) => l.assigned_to === params[0]).map((l) => ({ ...l })) }
  }
  if (/FROM users WHERE id = \$1/i.test(sql)) {
    const u = [REP, OTHER_REP, YOEL].find((x) => x.id === params[0])
    return { rows: u ? [{ id: u.id, name: u.name, email: u.email }] : [] }
  }
  return { rows: [] }
}

const txClient = { query: (sql, params) => fakeQuery(sql, params, 'tx'), release() {} }

function stub(rel, exports) {
  const p = path.join(__dirname, rel)
  require.cache[require.resolve(p)] = { id: p, filename: p, loaded: true, exports }
}
stub('../src/config/db.js', { query: (sql, params) => fakeQuery(sql, params, 'pool'), connect: async () => txClient })
stub('../src/services/email.js', { sendEmail: async (msg) => { state.emails.push(msg) } })
stub('../src/services/accountNumbers.js', {
  assignAccountNumber: async (q, leadId) => {
    state.assignCalls.push({ q, leadId })
    if (state.assignResult.reason === 'assigned') state.leads.find((l) => l.id === leadId).evident_customer_code = state.assignResult.code
    return state.assignResult
  },
  nextNumberInSeries: () => 'A3101',
})
const progressCalls = []
stub('../src/services/salesRepDailyReport.js', {
  computeRepMonthProgress: async (email, date) => {
    progressCalls.push([email, date])
    return { salesGoal: { target: 30000, current_value: 12000, progress_pct: 40 }, doctorsGoal: { target: 12, current_value: 3, progress_pct: 25 } }
  },
  evidentMtdForRep: async () => state.extra.mtd === undefined ? null : state.extra.mtd,
  DOCTORS_ONLY_REPS: { 'frederick@aimdentallab.com': {}, 'yoel@khdentallab.com': {} },
})
stub('../src/services/leadConversion.js', { convertLeadToClient: async (id) => { state.convertCalls.push(id); return { client: { id: 'c-x' } } } })

const route = require('../src/routes/rep')

async function withServer(fn) {
  const app = express()
  app.use(express.json())
  app.use('/api/rep', route)
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message })) // eslint-disable-line no-unused-vars
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)) })
  const base = `http://127.0.0.1:${server.address().port}/api/rep`
  const call = async (method, url, user, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: `Bearer ${token(user)}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch { json = text }
    return { status: res.status, body: json, headers: res.headers }
  }
  try { await fn(call) } finally { server.close() }
}

const NEW_LEAD = { doctor_name: 'Dr. Test', clinic_name: 'Test Dental', brand: 'Aim Dental', phone: '718', email: 't@x.com', address: '1 Main', notes: 'hi' }

test('scoping: staff is refused, admin needs rep_id, no token is 401', async () => {
  reset()
  await withServer(async (call) => {
    assert.equal((await call('GET', '/leads', STAFF)).status, 403)
    const a = await call('GET', '/leads', ADMIN)
    assert.equal(a.status, 400)
    assert.equal(a.body.error, 'rep_id is required')
    assert.equal((await call('GET', '/leads?rep_id=rep-1', ADMIN)).status, 200)
    assert.equal((await call('GET', '/leads')).status, 401)
  })
})

test('POST /leads validates doctor name and brand', async () => {
  reset()
  await withServer(async (call) => {
    assert.equal((await call('POST', '/leads', REP, { ...NEW_LEAD, doctor_name: ' ' })).status, 400)
    assert.equal((await call('POST', '/leads', REP, { ...NEW_LEAD, brand: 'Other Lab' })).status, 400)
    assert.equal(state.leads.length, 0)
  })
})

test('POST /leads saves the lead for the rep, numbers it in the same transaction, emails media@ once', async () => {
  reset()
  await withServer(async (call) => {
    const r = await call('POST', '/leads', REP, NEW_LEAD)
    assert.equal(r.status, 201)
    assert.equal(r.body.evident_customer_code, 'A3101')
    assert.equal(r.body.display_status, 'Lead')
    assert.equal(state.leads[0].assigned_to, 'rep-1')
    assert.equal(state.leads[0].status, 'Lead')
    assert.equal(state.assignCalls.length, 1)
    assert.equal(state.assignCalls[0].q, txClient)
    const order = state.txLog.filter((x) => x.who === 'tx').map((x) => x.sql.split(' ')[0])
    assert.deepEqual([order[0], order[order.length - 1]], ['BEGIN', 'COMMIT'])
    assert.equal(state.emails.length, 1)
    assert.equal(state.emails[0].to, 'media@aimdentallab.com')
    assert.match(state.emails[0].subject, /^New lead for Evident: A3101 Dr\. Test \(William Alexander\)$/)
  })
})

test('POST /leads with no series yet: saved, no number, media@ still hears about it once', async () => {
  reset()
  state.assignResult = { code: null, reason: 'no-series' }
  await withServer(async (call) => {
    const r = await call('POST', '/leads', REP, NEW_LEAD)
    assert.equal(r.status, 201)
    assert.equal(r.body.evident_customer_code, null)
    assert.equal(r.body.numbered, undefined)
    assert.equal(state.emails.length, 1)
    assert.equal(state.emails[0].to, 'media@aimdentallab.com')
    assert.equal(state.emails[0].subject, 'New lead, no account number yet: Dr. Test (William Alexander)')
    // Moving that lead on later, still without a series, doesn't email again.
    const moved = await call('PUT', `/leads/${state.leads[0].id}/status`, REP, { status: 'Contacted' })
    assert.equal(moved.status, 200)
    assert.equal(state.emails.length, 1)
  })
})

test('PUT Lead -> Contacted with no series: an older lead is emailed as not numbered yet', async () => {
  reset()
  state.assignResult = { code: null, reason: 'no-series' }
  state.leads.push({ id: 'l1', doctor_name: 'Dr. A', assigned_to: 'rep-1', status: 'Lead', evident_customer_code: null, created_via: null })
  await withServer(async (call) => {
    assert.equal((await call('PUT', '/leads/l1/status', REP, { status: 'Contacted' })).status, 200)
    assert.equal(state.emails.length, 1)
    assert.match(state.emails[0].subject, /^New lead, no account number yet: Dr\. A/)
    assert.equal((await call('PUT', '/leads/l1/status', REP, { status: 'Proposal' })).status, 200)
    assert.equal(state.emails.length, 1)
  })
})

test('GET /leads lists only the rep\'s own leads with display status', async () => {
  reset()
  state.leads.push(
    { id: 'l1', doctor_name: 'Dr. A', assigned_to: 'rep-1', status: 'Won', won_confirmed_at: null },
    { id: 'l2', doctor_name: 'Dr. B', assigned_to: 'rep-2', status: 'Lead' },
  )
  await withServer(async (call) => {
    const r = await call('GET', '/leads', REP)
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.map((l) => l.id), ['l1'])
    assert.equal(r.body[0].display_status, 'Won – waiting for first case')
  })
})

test('PUT /leads/:id/status: bad status 400, another rep\'s lead 404', async () => {
  reset()
  state.leads.push({ id: 'l2', doctor_name: 'Dr. B', assigned_to: 'rep-2', status: 'Lead', evident_customer_code: null })
  await withServer(async (call) => {
    assert.equal((await call('PUT', '/leads/l2/status', REP, { status: 'Maybe' })).status, 400)
    assert.equal((await call('PUT', '/leads/l2/status', REP, { status: 'Contacted' })).status, 404)
    assert.equal(state.leads[0].status, 'Lead')
  })
})

test('PUT status Won marks it waiting and never converts to a client', async () => {
  reset()
  state.leads.push({ id: 'l1', doctor_name: 'Dr. A', assigned_to: 'rep-1', status: 'Proposal', evident_customer_code: 'A3101' })
  await withServer(async (call) => {
    const r = await call('PUT', '/leads/l1/status', REP, { status: 'Won' })
    assert.equal(r.status, 200)
    assert.equal(r.body.display_status, 'Won – waiting for first case')
    assert.equal(state.leads[0].won_marked_at, 'now')
    assert.equal(state.convertCalls.length, 0)
    assert.equal(state.assignCalls.length, 0)
    assert.equal(state.emails.length, 0)
    assert.ok(state.activities.some((a) => a.type === 'status_change' && a.description === 'Status changed to Won'))
  })
})

test('PUT Lead -> Contacted on an unnumbered lead assigns a number and emails media@', async () => {
  reset()
  state.leads.push({ id: 'l1', doctor_name: 'Dr. A', assigned_to: 'rep-1', status: 'Lead', evident_customer_code: null })
  await withServer(async (call) => {
    const r = await call('PUT', '/leads/l1/status', REP, { status: 'Contacted' })
    assert.equal(r.status, 200)
    assert.equal(r.body.evident_customer_code, 'A3101')
    assert.equal(state.assignCalls.length, 1)
    assert.equal(state.assignCalls[0].q, txClient)
    assert.equal(state.leads[0].last_contacted_at, 'now')
    assert.equal(state.emails.length, 1)
    assert.equal(state.emails[0].to, 'media@aimdentallab.com')
  })
})

test('PUT status on a lead whose first case already booked is refused', async () => {
  reset()
  state.leads.push({ id: 'l1', doctor_name: 'Dr. A', assigned_to: 'rep-1', status: 'Won', evident_customer_code: 'A3101', won_confirmed_at: '2026-12-14', converted_to_client_id: 'c1' })
  await withServer(async (call) => {
    assert.equal((await call('PUT', '/leads/l1/status', REP, { status: 'Lost' })).status, 409)
    assert.equal(state.leads[0].status, 'Won')
  })
})


test('GET /home: progress for the rep, needs-you list from the rep\'s own rows', async () => {
  reset()
  const seen = []
  state.extra.handler = async (sql, params) => {
    seen.push({ sql, params })
    if (/won_marked_at < NOW\(\) - interval '7 days'/.test(sql)) return { rows: [{ id: 'l2', doctor_name: 'Dr. Kim', days: 8 }] }
    if (/interval '5 days'/.test(sql) && /COUNT\(\*\)/.test(sql)) return { rows: [{ total: 14 }] }
    if (/interval '5 days'/.test(sql)) return { rows: [{ id: 'l1', doctor_name: 'Dr. Patel', days: 5 }] }
    if (/case_status_events/.test(sql)) return { rows: [{ client_id: 'c1', doctor_name: 'Dr. Lee', count: 2 }] }
    return null
  }
  await withServer(async (call) => {
    const r = await call('GET', '/home', REP)
    assert.equal(r.status, 200)
    assert.match(r.body.today, /^\d{4}-\d{2}-\d{2}$/)
    assert.deepEqual(progressCalls.at(-1), ['williama@aimdentallab.com', r.body.today])
    assert.equal(r.body.billedThisMonth, 12000)
    assert.equal(r.body.newDoctorsThisMonth, 3)
    assert.equal(r.body.followUpsTotal, 14)
    assert.equal(r.body.salesTracked, true)
    assert.deepEqual(r.body.needsYou.map((i) => i.text), [
      'Dr. Patel: follow up (5 days since last contact)',
      'Dr. Kim: marked Won 8 days ago, no case yet',
      'Dr. Lee: 2 cases shipped',
    ])
    assert.ok(seen.every((q) => q.params[0] === 'rep-1'), 'every home query is scoped to the rep')
  })
})

test('GET /doctors lists the rep\'s doctors; another rep\'s doctor\'s cases are 404', async () => {
  reset()
  const clients = [
    { id: 'c1', doctor_name: 'Dr. Lee', assigned_to: 'rep-1' },
    { id: 'c2', doctor_name: 'Dr. Other', assigned_to: 'rep-2' },
  ]
  state.extra.handler = async (sql, params) => {
    if (/FROM clients cl/.test(sql) && /cl.assigned_to = \$1/.test(sql) && !/cl.id = \$2/.test(sql)) {
      return { rows: clients.filter((c) => c.assigned_to === params[0]).map((c) => ({ ...c, open_cases: 1, last_booked_on: '2026-12-01' })) }
    }
    if (/FROM clients/.test(sql) && /id = \$2/.test(sql)) {
      return { rows: clients.filter((c) => c.assigned_to === params[0] && c.id === params[1]) }
    }
    if (/FROM cases/.test(sql)) {
      return { rows: [
        { id: 'k1', evident_case_number: '10150', patient: 'A', product: 'Crown', booked_on: '2026-12-01', ship_date: null, value: 100, billed_value: 0, evident_status: 'Held', status: 'In Production' },
        { id: 'k2', evident_case_number: '10151', patient: 'B', product: 'Crown', booked_on: '2026-11-20', ship_date: '2026-11-28', value: 90, billed_value: 90, evident_status: 'Sent', status: 'Completed' },
      ] }
    }
    return null
  }
  await withServer(async (call) => {
    const list = await call('GET', '/doctors', REP)
    assert.equal(list.status, 200)
    assert.deepEqual(list.body.map((d) => d.id), ['c1'])
    assert.equal((await call('GET', '/doctors/c2/cases', REP)).status, 404)
    const cases = await call('GET', '/doctors/c1/cases', REP)
    assert.equal(cases.status, 200)
    assert.deepEqual(cases.body.map((c) => [c.step, c.on_hold]), [['In Production', true], ['Shipped', false]])
    assert.ok(!('evident_status' in cases.body[0]))
  })
})

// ── Sales, billing, invoice copies ──────────────────────────────────────────
const todayNy = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
const salesHandler = (clients) => async (sql, params) => {
  if (/FROM clients WHERE assigned_to = \$1 AND id = \$2/.test(sql)) return { rows: clients.filter((c) => c.assigned_to === params[0] && c.id === params[1]) }
  if (/FROM evident_invoice_days/.test(sql) && /cl.assigned_to = \$1/.test(sql)) return { rows: [{ doctor_name: 'Dr. Lee', amount: '500.25' }] }
  if (/FROM cases c/.test(sql) && /cl.assigned_to = \$1/.test(sql)) return { rows: [{ doctor_name: 'Dr. Lee', amount: '800' }, { doctor_name: 'Dr. Kim', amount: '200' }] }
  if (/FROM evident_invoice_days/.test(sql) && /client_name = \$1/.test(sql)) return { rows: [{ evident_case_number: '10150', patient: 'A', invoice_date: '2026-12-02', amount: '120.50' }, { evident_case_number: '10151', patient: 'B', invoice_date: '2026-12-03', amount: '80' }] }
  return null
}
const CLIENTS = [
  { id: 'c1', doctor_name: 'Dr. Lee', evident_customer_code: 'A1301', assigned_to: 'rep-1' },
  { id: 'c2', doctor_name: 'Dr. Other', evident_customer_code: 'KH2108', assigned_to: 'rep-2' },
]

test('GET /sales this month uses Evident\'s per-rep MTD totals when there', async () => {
  reset()
  state.extra.handler = salesHandler(CLIENTS)
  state.extra.mtd = 1234.5
  const today = todayNy()
  await withServer(async (call) => {
    const r = await call('GET', `/sales?from=${today.slice(0, 8)}01&to=${today}`, REP)
    assert.equal(r.status, 200)
    assert.equal(r.body.billed.total, 1234.5)
    assert.equal(r.body.billed.source, 'evident')
    assert.equal(r.body.booked.total, 1234.5)
    assert.deepEqual(r.body.billed.byDoctor, [{ doctor_name: 'Dr. Lee', amount: 500.25 }])
    assert.equal(r.body.note, null)
  })
})

test('GET /sales: no MTD email, or another range, sums the CRM with a note', async () => {
  reset()
  state.extra.handler = salesHandler(CLIENTS)
  state.extra.mtd = null
  const today = todayNy()
  await withServer(async (call) => {
    const r = await call('GET', `/sales?from=${today.slice(0, 8)}01&to=${today}`, REP)
    assert.equal(r.body.billed.total, 500.25)
    assert.equal(r.body.billed.source, 'crm')
    assert.equal(r.body.booked.total, 1000)
    assert.equal(r.body.note, "From the CRM's case records; may differ slightly from Evident's own per-rep totals.")
    assert.equal((await call('GET', '/sales?from=2026-12-10&to=2026-12-01', REP)).status, 400)
  })
})

test('GET /doctors/:id/billing: the rep\'s own doctor only, labelled not an invoice', async () => {
  reset()
  state.extra.handler = salesHandler(CLIENTS)
  await withServer(async (call) => {
    assert.equal((await call('GET', '/doctors/c2/billing?from=2026-12-01&to=2026-12-10', REP)).status, 404)
    const r = await call('GET', '/doctors/c1/billing?from=2026-12-01&to=2026-12-10', REP)
    assert.equal(r.status, 200)
    assert.equal(r.body.label, 'Billing summary (not an invoice)')
    assert.equal(r.body.total, 200.5)
    assert.equal(r.body.rows.length, 2)
    assert.equal(r.body.doctor.doctor_name, 'Dr. Lee')
  })
})

test('POST /invoice-requests: emails only the office, logs it on the doctor; another rep\'s doctor is 404', async () => {
  reset()
  state.extra.handler = salesHandler(CLIENTS)
  await withServer(async (call) => {
    assert.equal((await call('POST', '/invoice-requests', REP, { client_id: 'c2', from: '2026-12-01', to: '2026-12-10' })).status, 404)
    assert.equal(state.emails.length, 0)
    const r = await call('POST', '/invoice-requests', REP, { client_id: 'c1', from: '2026-12-01', to: '2026-12-10', note: 'for <the> office' })
    assert.equal(r.status, 201)
    assert.equal(state.emails.length, 1)
    assert.equal(state.emails[0].to, 'media@aimdentallab.com')
    assert.ok(!state.emails[0].cc && !state.emails[0].bcc)
    assert.equal(state.emails[0].subject, 'Invoice copy request: A1301 Dr. Lee (2026-12-01 to 2026-12-10)')
    assert.match(state.emails[0].html, /for &lt;the&gt; office/)
    assert.ok(state.activities.some((a) => a.entity_type === 'client' && a.entity_id === 'c1' && a.type === 'invoice_request'))
  })
})

// ── Reports ─────────────────────────────────────────────────────────────────
test('GET /reports: unknown kind 404; leads CSV downloads with a dated filename', async () => {
  reset()
  state.leads.push(
    { id: 'l1', doctor_name: 'Smith, John', clinic_name: 'Smile', brand: 'Aim Dental', assigned_to: 'rep-1', status: 'Won', won_confirmed_at: null, evident_customer_code: 'A3101', created_at: '2026-12-02' },
    { id: 'l2', doctor_name: 'Dr. B', assigned_to: 'rep-2', status: 'Lead', created_at: '2026-12-02' },
  )
  await withServer(async (call) => {
    assert.equal((await call('GET', '/reports/invoices', REP)).status, 404)
    const r = await call('GET', '/reports/leads?format=csv&from=2026-12-01&to=2026-12-10', REP)
    assert.equal(r.status, 200)
    assert.match(r.headers.get('content-type'), /text\/csv/)
    assert.equal(r.headers.get('content-disposition'), 'attachment; filename="leads-2026-12-01-to-2026-12-10.csv"')
    const lines = r.body.split('\r\n')
    assert.match(lines[0], /^Doctor,Practice,Brand,Status,Account number/)
    assert.match(lines[1], /^"Smith, John",Smile,Aim Dental,Won – waiting for first case,A3101/)
    assert.ok(!r.body.includes('Dr. B'))
    const j = await call('GET', '/reports/leads?from=2026-12-01&to=2026-12-10', REP)
    assert.equal(j.body.kind, 'leads')
    assert.equal(j.body.rows.length, 1)
    assert.ok(Array.isArray(j.body.columns))
  })
})

test('GET /reports/cases for another rep\'s doctor is 404', async () => {
  reset()
  state.extra.handler = salesHandler(CLIENTS)
  await withServer(async (call) => {
    assert.equal((await call('GET', '/reports/cases?doctor_id=c2', REP)).status, 404)
  })
})

test('GET /leads/:id: own lead with display status; another rep\'s is 404', async () => {
  reset()
  state.leads.push(
    { id: 'l1', doctor_name: 'Dr. A', assigned_to: 'rep-1', status: 'Won', won_confirmed_at: null },
    { id: 'l2', doctor_name: 'Dr. B', assigned_to: 'rep-2', status: 'Lead' },
  )
  await withServer(async (call) => {
    const r = await call('GET', '/leads/l1', REP)
    assert.equal(r.status, 200)
    assert.equal(r.body.display_status, 'Won – waiting for first case')
    assert.equal((await call('GET', '/leads/l2', REP)).status, 404)
  })
})

test('Usher works from Yoel\'s leads: sees them, adds to them, changes are signed by Usher', async () => {
  reset()
  state.assignResult = { code: 'KH3103', reason: 'assigned' }
  state.leads.push(
    { id: 'y1', doctor_name: 'Dr. Yoel Lead', assigned_to: YOEL.id, status: 'Lead', evident_customer_code: 'KH3102' },
    { id: 'w1', doctor_name: 'Dr. William Lead', assigned_to: 'rep-1', status: 'Lead', evident_customer_code: 'A3105' },
  )
  await withServer(async (call) => {
    const list = await call('GET', '/leads', USHER)
    assert.equal(list.status, 200)
    assert.deepEqual(list.body.map((l) => l.id), ['y1'])

    const added = await call('POST', '/leads', USHER, { ...NEW_LEAD, brand: 'Kings Highway' })
    assert.equal(added.status, 201)
    assert.equal(added.body.evident_customer_code, 'KH3103')
    assert.equal(state.leads[2].assigned_to, YOEL.id)
    assert.equal(state.emails[0].subject, 'New lead for Evident: KH3103 Dr. Test (Usher Klein for Yoel Klein)')

    assert.equal((await call('PUT', '/leads/y1/status', USHER, { status: 'Contacted' })).status, 200)
    assert.equal(state.activities.at(-1).created_by, USHER.id)
    assert.equal((await call('PUT', '/leads/w1/status', USHER, { status: 'Contacted' })).status, 404)

    // Yoel himself is unchanged and sees the lead Usher added.
    const yoel = await call('GET', '/leads', YOEL)
    assert.deepEqual(yoel.body.map((l) => l.id).sort(), ['lead-3', 'y1'])
  })
})
