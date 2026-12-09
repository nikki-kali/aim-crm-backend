const test = require('node:test')
const assert = require('node:assert/strict')
const { repKeyFromSalesperson, extractRepColumns, repColumnsTotal, optionalReps } = require('../../src/services/evidentReport/parseEvident')
const { yoelNewDoctorsFrom, fredNewDoctorsFrom } = require('../../src/services/evidentReport/evidentDay')

// Evident's tables use <td> for the header row too.
const table = (headers, rows) => `<table><tr>${headers.map((h) => `<td>${h}</td>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`
const ytd = (repCols) => ({ subject: 'YTD Booked Cases - Nadine', html: table(['Ref', 'Customer Name', 'Cases (Total)', 'Sales Value (Total)', 'N/A', ...repCols], [['', '', '8073', '823981.88', '792796.01', ...repCols.map(() => '1')]]) })
const report = { subject: 'New Doctors - Yoel (by first booking)', html: table(['Customer Code', 'Customer Name', 'First Booking', 'Cases (Total)'], [['KH1', 'DR. NEW', '2026-12-07', '1'], ['KH2', 'DR. NOV', '2026-11-20', '2']]) }

test('Yoel Klein is recognised as a salesperson, and Frederick is still Frederick', () => {
  for (const n of ['Klein, Yoel', 'Yoel Klein', 'yoel', 'KLEIN']) assert.equal(repKeyFromSalesperson(n), 'yoel', n)
  assert.equal(repKeyFromSalesperson('Zareh, Frederick'), 'fred')
  assert.equal(repKeyFromSalesperson('Kleinman'), null)
})

test('MTD columns: Yoel appears only once Evident has a column for him', () => {
  const withYoel = extractRepColumns(['Ref', 'N/A', 'Alexander, William', 'Klein, Yoel'], { 'N/A': '5', 'Alexander, William': '1', 'Klein, Yoel': '7' })
  assert.equal(withYoel.yoel, 7)
  const without = extractRepColumns(['Ref', 'N/A', 'Alexander, William'], { 'N/A': '5', 'Alexander, William': '1' })
  assert.equal('yoel' in without, false)
})

test('the company total counts every rep column, Frederick and Yoel included', () => {
  assert.equal(repColumnsTotal({ na: 100, james: 0, william: 20.5, fred: 10, yoel: 7.25 }), 137.75)
  assert.equal(repColumnsTotal({ na: 100, william: 20 }), 120)
  assert.equal(repColumnsTotal(null), null)
})

test('optional rep figures are copied only when present', () => {
  assert.deepEqual(optionalReps({ na: 1, fred: 2, yoel: 3 }), { fred: 2, yoel: 3 })
  assert.deepEqual(optionalReps({ na: 1 }), {})
  assert.deepEqual(optionalReps(null), {})
})

test("Yoel's own New Doctors report is read like Frederick's", () => {
  const y = yoelNewDoctorsFrom([report, ytd(['Alexander, William'])], '2026-12-08')
  assert.equal(y.source, 'report')
  assert.deepEqual(y.current.map((d) => d.name), ['DR. NEW'])
  assert.deepEqual(y.previous.map((d) => d.name), ['DR. NOV'])
  // Frederick's report is not Yoel's.
  assert.equal(fredNewDoctorsFrom([report], '2026-12-08'), null)
})

test('no report: no Klein column in YTD Booked means zero; a Klein column or no YTD means unknown', () => {
  assert.deepEqual(yoelNewDoctorsFrom([ytd(['Alexander, William'])], '2026-12-08'), { current: [], previous: [], source: 'noBookings' })
  assert.equal(yoelNewDoctorsFrom([ytd(['Alexander, William', 'Klein, Yoel'])], '2026-12-08'), null)
  assert.equal(yoelNewDoctorsFrom([], '2026-12-08'), null)
})

test("Yoel's booked and billed rows don't break the Leadership Dashboard (9 Dec crash)", () => {
  const { buildReport2Email } = require('../../src/services/evidentReport/buildReport')
  const agg = {
    runDate: '2026-12-08', missing: [],
    companyDailyBookedRows: [{ salesperson: 'Klein, Yoel', value: 50 }, { salesperson: 'William Alexander', value: 10 }],
    companyDailyBilledRows: [{ salesperson: 'yoel - sal', value: 20, billedValue: 20 }],
    companyMtdBookedByRep: { na: 1, james: 0, william: 3, fred: 0, yoel: 70 },
    companyMtdBilledByRep: { na: 1, james: 0, william: 3, fred: 0, yoel: 20 },
  }
  assert.doesNotThrow(() => buildReport2Email(agg, []))
})
