const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

// Stub the database before anything loads it (convertLeadToClient uses it).
const dbPath = path.join(__dirname, '../src/config/db.js')
const dbCalls = []
let dbLead = null
require.cache[require.resolve(dbPath)] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: {
    query: async (sql, params) => {
      dbCalls.push({ sql, params })
      if (/SELECT \* FROM leads/i.test(sql)) return { rows: dbLead ? [dbLead] : [] }
      return { rows: [] }
    },
  },
}

const { leadDisplayStatus, needsAccountNumber, newLeadEmail, REP_LEAD_STATUSES } = require('../src/services/repLeads')
const { convertLeadToClient } = require('../src/services/leadConversion')

test('the six lead statuses', () => {
  assert.deepEqual(REP_LEAD_STATUSES, ['Lead', 'Contacted', 'Proposal', 'Pending', 'Won', 'Lost'])
})

test('Won shows as waiting until the first case is confirmed', () => {
  assert.equal(leadDisplayStatus({ status: 'Won', won_confirmed_at: null }), 'Won – waiting for first case')
  assert.equal(leadDisplayStatus({ status: 'Won', won_confirmed_at: '2026-12-14' }), 'Won')
  assert.equal(leadDisplayStatus({ status: 'Contacted' }), 'Contacted')
})

test('a number is needed once a lead moves past Lead without one', () => {
  assert.equal(needsAccountNumber('Lead', null), false)
  assert.equal(needsAccountNumber('Contacted', null), true)
  assert.equal(needsAccountNumber('Contacted', 'A3101'), false)
  assert.equal(needsAccountNumber('Lost', null), false, 'a lost lead never gets an Evident account')
})

test('new-lead email to the office: subject and escaped details', () => {
  const { subject, html } = newLeadEmail({
    lead: { doctor_name: 'Dr. Test', clinic_name: 'Test Dental', brand: 'Aim Dental', evident_customer_code: 'A3102', phone: '718', email: 't@x.com', address: '1 Main', notes: 'a <b>' },
    repName: 'William Alexander',
  })
  assert.equal(subject, 'New lead for Evident: A3102 Dr. Test (William Alexander)')
  assert.match(html, /a &lt;b&gt;/)
  for (const v of ['A3102', 'Aim Dental', 'Test Dental', '718', 't@x.com', '1 Main', 'William Alexander']) assert.ok(html.includes(v), v)
})

test('new-lead email without an account number says so and what to do', () => {
  const { subject, html } = newLeadEmail({
    lead: { doctor_name: 'Dr. Test', brand: 'Kings Highway', evident_customer_code: null },
    repName: 'William Alexander',
  })
  assert.equal(subject, 'New lead, no account number yet: Dr. Test (William Alexander)')
  assert.match(html, /William Alexander has no account number series for Kings Highway yet/)
  assert.ok(!/with the account number below/.test(html))
  assert.ok(!/null|undefined/.test(subject + html))
})

test('convertLeadToClient on a numbered lead marks it Won but creates no client', async () => {
  dbCalls.length = 0
  dbLead = { id: 'l1', doctor_name: 'Dr. Test', evident_customer_code: 'A3101', converted_to_client_id: null, assigned_to: 'u1' }
  const result = await convertLeadToClient('l1', { actorId: 'admin1' })
  assert.deepEqual(result, { pending: true })
  assert.ok(!dbCalls.some((c) => /INSERT INTO clients/i.test(c.sql)))
  const upd = dbCalls.find((c) => /^\s*UPDATE leads/i.test(c.sql))
  assert.match(upd.sql, /status\s*=\s*'Won'/)
  assert.match(upd.sql, /won_marked_at/)
})

// ── confirmWonLeads ─────────────────────────────────────────────────────────
const { confirmWonLeads } = require('../src/services/repLeads')

function syncQ({ leads = [], clients = [] }) {
  const calls = []
  return {
    calls,
    async query(sql, params = []) {
      calls.push({ sql, params })
      if (/FROM leads/i.test(sql) && /ANY\(\$1/.test(sql)) return { rows: leads.filter((l) => params[0].includes(l.evident_customer_code)) }
      if (/FROM clients/i.test(sql)) return { rows: clients.filter((c) => c.evident_customer_code === params[0]) }
      return { rows: [] }
    },
  }
}
const waitingLead = { id: 'l1', doctor_name: 'Dr. Jane Smith', evident_customer_code: 'A3101', status: 'Won', converted_to_client_id: null, assigned_to: 'rep-1', phone: '718-555-0100', email: 'jane@x.com', address: '1 Main St' }
const holder = { id: 'c1', doctor_name: 'JANE SMITH', evident_customer_code: 'A3101', assigned_to: null, original_lead_id: null, phone: '', email: null, address: '' }

test('confirmWonLeads: the one doctor holding the code confirms the lead', async () => {
  const q = syncQ({ leads: [waitingLead], clients: [holder] })
  const out = await confirmWonLeads(q, ['A3101'])
  assert.deepEqual(out, { confirmed: [{ leadId: 'l1', clientId: 'c1', code: 'A3101', doctorName: 'Dr. Jane Smith' }], unmatched: [] })
  const leadUpd = q.calls.find((c) => /^\s*UPDATE leads/i.test(c.sql))
  assert.match(leadUpd.sql, /status\s*=\s*'Won'/)
  assert.match(leadUpd.sql, /won_confirmed_at\s*=\s*NOW\(\)/)
  assert.ok(leadUpd.params.includes('c1') && leadUpd.params.includes('l1'))
  const clientUpd = q.calls.find((c) => /^\s*UPDATE clients/i.test(c.sql))
  assert.match(clientUpd.sql, /assigned_to\s*=\s*COALESCE\(assigned_to/)
  assert.match(clientUpd.sql, /original_lead_id\s*=\s*COALESCE\(original_lead_id/)
  assert.match(clientUpd.sql, /phone\s*=\s*COALESCE\(NULLIF\(phone, ''\)/)
  assert.match(clientUpd.sql, /email\s*=\s*COALESCE\(NULLIF\(email, ''\)/)
  assert.match(clientUpd.sql, /address\s*=\s*COALESCE\(NULLIF\(address, ''\)/)
  for (const v of ['c1', 'rep-1', 'l1', '718-555-0100', 'jane@x.com', '1 Main St']) assert.ok(clientUpd.params.includes(v), v)
  const acts = q.calls.filter((c) => /INSERT INTO activities/i.test(c.sql))
  assert.equal(acts.length, 1)
  assert.match(acts[0].sql, /'lead'[\s\S]*'client'/)
})

test('confirmWonLeads: a lead never marked Won is still confirmed', async () => {
  const q = syncQ({ leads: [{ ...waitingLead, status: 'Proposal' }], clients: [holder] })
  const out = await confirmWonLeads(q, ['A3101'])
  assert.equal(out.confirmed.length, 1)
})

test('confirmWonLeads: several doctors hold the code — the name match wins, else unmatched', async () => {
  const other = { ...holder, id: 'c2', doctor_name: 'Bright Smiles Dental' }
  const q1 = syncQ({ leads: [waitingLead], clients: [other, holder] })
  assert.equal((await confirmWonLeads(q1, ['A3101'])).confirmed[0].clientId, 'c1')
  const q2 = syncQ({ leads: [waitingLead], clients: [other, { ...other, id: 'c3', doctor_name: 'Another Office' }] })
  const out = await confirmWonLeads(q2, ['A3101'])
  assert.deepEqual(out, { confirmed: [], unmatched: ['A3101'] })
  assert.ok(!q2.calls.some((c) => /^\s*UPDATE/i.test(c.sql)))
})

test('confirmWonLeads: no doctor holds the code (or only a placeholder) — unmatched', async () => {
  const q = syncQ({ leads: [waitingLead], clients: [{ ...holder, doctor_name: 'EviSmart Default Customer' }] })
  assert.deepEqual(await confirmWonLeads(q, ['A3101']), { confirmed: [], unmatched: ['A3101'] })
})

test('confirmWonLeads: an already converted lead is skipped; no codes, no queries', async () => {
  const q = syncQ({ leads: [{ ...waitingLead, converted_to_client_id: 'c9' }], clients: [holder] })
  assert.deepEqual(await confirmWonLeads(q, ['A3101']), { confirmed: [], unmatched: [] })
  const q0 = syncQ({})
  assert.deepEqual(await confirmWonLeads(q0, []), { confirmed: [], unmatched: [] })
  assert.equal(q0.calls.length, 0)
})

test('confirmWonLeads: among several holders, the practice name also counts as a match', async () => {
  const practice = { ...holder, id: 'c4', doctor_name: 'BRIGHT SMILES DENTAL' }
  const q = syncQ({ leads: [{ ...waitingLead, clinic_name: 'Bright Smiles Dental' }], clients: [practice, { ...holder, id: 'c5', doctor_name: 'Other Office' }] })
  assert.equal((await confirmWonLeads(q, ['A3101'])).confirmed[0].clientId, 'c4')
})
