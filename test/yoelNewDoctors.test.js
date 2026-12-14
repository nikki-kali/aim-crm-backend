const test = require('node:test')
const assert = require('node:assert/strict')
const { yoelNewDoctorsFromCrm } = require('../src/services/yoelNewDoctors')

// Every day of the past month up to `last` applied by the CRM's daily sync.
const appliedThrough = (last) => {
  const out = new Set()
  for (let d = new Date(`${last}T00:00:00Z`), i = 0; i < 45; i += 1, d.setUTCDate(d.getUTCDate() - 1)) out.add(d.toISOString().slice(0, 10))
  return async () => out
}
const CLIENTS = [
  { name: 'DR. IRA  BIDERMAN', code: 'KH3101' },
  { name: 'DR. OLD', code: 'KH2193' },
  { name: 'INNABI', code: 'KH2283' },
  { name: 'DR. TRAN', code: 'KH2291' },
  { name: 'HARBOR DENTAL (KH2290)', code: 'KH2290' },
  { name: 'ODA', code: 'KH2457' },
  { name: 'DR. NOCODE', code: null },
]
const FIRST = [
  { code: 'KH3101', client_name: null, first: '2026-12-01', cases: '4' },
  { code: 'KH2193', client_name: null, first: '2026-07-28', cases: '53' },
  { code: 'KH2283', client_name: null, first: '2026-11-03', cases: '17' },
  { code: 'KH2291', client_name: null, first: '2026-09-04', cases: '31' },
  { code: 'KH2290', client_name: null, first: '2026-11-17', cases: '1' }, // same office as KH2291
  { code: null, client_name: 'DR. NOCODE', first: '2026-12-09', cases: '2' },
]
const deps = (over = {}) => {
  const calls = { params: [] }
  return {
    calls,
    appliedDates: appliedThrough('2026-12-11'),
    bookingRows: async () => { throw new Error('not needed once the day is in the CRM') },
    query: async (sql, params) => {
      calls.params.push(params)
      return { rows: /FROM clients/.test(sql) ? CLIENTS : FIRST }
    },
    ...over,
  }
}

test("a doctor is new in the month of the account's first booking; an office already sending is not new", async () => {
  const r = await yoelNewDoctorsFromCrm('2026-12-11', deps())
  assert.equal(r.source, 'crm')
  assert.deepEqual(r.current.map((d) => [d.name, d.firstCaseIso, d.cases]), [['DR. IRA BIDERMAN', '2026-12-01', 4], ['DR. NOCODE', '2026-12-09', 2]])
  assert.deepEqual(r.previous.map((d) => d.name), ['INNABI'])
})

test("every account of an office is looked up, not only the ones filed under Yoel", async () => {
  const d = deps()
  await yoelNewDoctorsFromCrm('2026-12-11', d)
  assert.ok(d.calls.params[1][0].includes('KH2217'))
})

test("before the morning sync, the report day comes from that day's Daily Booking Report", async () => {
  const rows = [
    { customerCode: 'A9001', customerName: 'Brook, Ann', salesperson: 'Klein, Yoel' }, // a brand-new account of his
    { customerCode: 'A9001', customerName: 'Brook, Ann', salesperson: 'Klein, Yoel' },
    { customerCode: 'KH2193', customerName: 'DR. OLD', salesperson: 'Klein, Yoel' }, // an old one
    { customerCode: 'KH2457', customerName: 'ODA', salesperson: '' }, // his in the CRM, first case today
    { customerCode: 'A1', customerName: 'DR. OTHER', salesperson: 'william' },
  ]
  const r = await yoelNewDoctorsFromCrm('2026-12-14', deps({ appliedDates: appliedThrough('2026-12-13'), bookingRows: async () => rows }))
  assert.deepEqual(r.current.filter((d) => d.firstCaseIso === '2026-12-14').map((d) => [d.code, d.name, d.cases]), [['KH2457', 'ODA', 1], ['A9001', 'Ann Brook', 2]])
  assert.equal(r.current.length, 4)
})

test('unknown stays unknown: an earlier day not synced, or no booking report for the day', async () => {
  assert.equal(await yoelNewDoctorsFromCrm('2026-12-14', deps({ appliedDates: appliedThrough('2026-12-10'), bookingRows: async () => [] })), null)
  assert.equal(await yoelNewDoctorsFromCrm('2026-12-14', deps({ appliedDates: appliedThrough('2026-12-13'), bookingRows: async () => null })), null)
})
