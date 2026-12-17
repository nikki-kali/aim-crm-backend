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

test('no report but he has bookings: counted from his own YTD Booked Cases email', () => {
  const own = (rows) => ({ subject: "YTD Booked Cases - Frederick's Doctors", html: table(['Ref', 'Case Number', 'Customer Name', 'Product Name', 'Cases (Total)', 'Sales Value (Total Billed)', 'Sales Value (Total WIP)', 'Sales Value (Total)', 'First Arrival'], [...rows, ['', '', '', '', String(rows.length), '', '90', '90', '']]) })
  const row = (ref, name, date) => [ref, 'PATIENT', name, 'Zirconia', '1', '', '90', '90', date]
  const company = ytd(['Zareh, Frederick'])
  const f = fredNewDoctorsFrom([company, own([row('11340', 'Dr. Kevin Grant', '2026-12-16')])], '2026-12-16')
  assert.deepEqual(f.current.map((d) => [d.name, d.firstCaseIso]), [['Dr. Kevin Grant', '2026-12-16']])
  assert.deepEqual([f.previous, f.source], [[], 'ownYtd'])
  // A repeat case counts the doctor once, in the month of the first case.
  const g = fredNewDoctorsFrom([company, own([row('3', 'Dr. B', '2026-12-10'), row('1', 'Dr. B', '2026-11-30'), row('2', 'Dr. C', '2026-03-02'), row('4', 'Dr. D', '2026-12-18')])], '2026-12-16')
  assert.deepEqual([g.current.length, g.previous.map((d) => d.name)], [0, ['Dr. B']])
  // His own New Doctors report still wins.
  assert.equal(fredNewDoctorsFrom([report, company, own([row('1', 'Dr. B', '2026-12-10')])], '2026-12-16').source, 'report')
  // His column is there but his own email is empty: unknown.
  assert.equal(fredNewDoctorsFrom([company, { subject: "YTD Booked Cases - Frederick's Doctors", html: '<p>No data was returned</p>' }], '2026-12-16'), null)
})

test('no report but he has bookings, or no YTD report: unknown (null), never zero', () => {
  assert.equal(fredNewDoctorsFrom([ytd(['Delaney, James', 'Zareh, Frederick'])], '2026-12-03'), null)
  assert.equal(fredNewDoctorsFrom([], '2026-12-03'), null)
})
