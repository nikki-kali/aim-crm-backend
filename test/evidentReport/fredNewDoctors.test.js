const test = require('node:test')
const assert = require('node:assert/strict')
const { fredNewDoctorsFrom } = require('../../src/services/evidentReport/evidentDay')

// Evident's tables use <td> for the header row too.
const table = (headers, rows) => `<table><tr>${headers.map((h) => `<td>${h}</td>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`
const ytd = (repCols) => ({ subject: 'YTD Booked Cases - Nadine', html: table(['Ref', 'Customer Name', 'Cases (Total)', 'Sales Value (Total)', 'N/A', ...repCols], [['', '', '8073', '823981.88', '792796.01', ...repCols.map(() => '1')]]) })
const report = { subject: 'New Doctors - Frederick (by first booking)', html: table(['Customer Code', 'Customer Name', 'First Booking', 'Cases (Total)'], [['A1', 'SMILE DENTAL', '2026-12-02', '1'], ['A2', 'DR. OLD', '2026-11-27', '2'], ['A3', 'DR. FUTURE', '2026-12-09', '1']]) }

test('Frederick\'s own New Doctors report is read like James\'s and William\'s', () => {
  const f = fredNewDoctorsFrom([report, ytd(['Delaney, James'])], '2026-12-03')
  assert.equal(f.source, 'report')
  assert.deepEqual(f.current.map((d) => d.firstCaseIso), ['2026-12-02'])
  assert.deepEqual(f.previous.map((d) => d.firstCaseIso), ['2026-11-27'])
})

test('no report: no Zareh column in YTD Booked means no bookings, so zero', () => {
  assert.deepEqual(fredNewDoctorsFrom([ytd(['Delaney, James', 'Alexander, WIlliam'])], '2026-12-03'), { current: [], previous: [], source: 'noBookings' })
  // In January last month is last year, which YTD does not cover.
  assert.equal(fredNewDoctorsFrom([ytd(['Delaney, James'])], '2027-01-05').previous, null)
})

test('no report but he has bookings, or no YTD report: unknown (null), never zero', () => {
  assert.equal(fredNewDoctorsFrom([ytd(['Delaney, James', 'Zareh, Frederick'])], '2026-12-03'), null)
  assert.equal(fredNewDoctorsFrom([], '2026-12-03'), null)
})
