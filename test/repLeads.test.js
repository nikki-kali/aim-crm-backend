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
