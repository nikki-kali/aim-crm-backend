// Frederick Zareh's doctors-only Daily Sales Report (user request, 2026-12-03:
// new doctors only, 2 a week and 8 a month, no sales target). No Gmail in
// tests: the Evident emails are stubbed BEFORE the report module loads.
const test = require('node:test')
const assert = require('node:assert/strict')
const gmailFetch = require('../src/services/evidentReport/gmailFetch')
const gifRenderer = require('../src/services/goalBarGifRenderer')

const table = (headers, rows) => `<table><tr>${headers.map((h) => `<td>${h}</td>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`
const DAY = '2026-12-03'
let inbox = []
let D = DAY
const day = (subject, html, date = D) => ({ subject, html, date, internalDate: Date.parse(`${date}T23:00:00Z`) })
const fullDay = () => [
  day('Daily Booking Report - Nadine', table(['Ref', 'Case Number', 'Customer Code', 'Customer Name', 'Sales Value (Total)', 'Salesperson'], [
    ['1', 'A, B', 'A9', 'SMILE DENTAL', '120', 'Zareh, Frederick'],
    ['2', 'C, D', 'A1', 'DR. OTHER', '50', 'william'],
    ['3', 'E, F', 'A2', 'DR. THIRD', '70', ''],
    ['', '', '', '', '240', ''],
  ])),
  day('Daily Billed Report - Nadine', table(['Ref', 'Case Number', 'Customer Code', 'Customer Name', 'Sales Value (Total)', 'Sales Value (Total Billed)', 'Salesperson'], [
    ['4', 'G, H', 'A9', 'SMILE DENTAL', '80', '80', 'Zareh, Frederick'],
    ['5', 'I, J', 'A9', 'SMILE DENTAL', '40', '', 'Zareh, Frederick'],
    ['6', 'K, L', 'A1', 'DR. OTHER', '30', '30', 'william'],
    ['', '', '', '', '150', '110', ''],
  ])),
  day('Last Month vs MTD Billed (rolling)', table(['Ref', 'Month (Invoice)', 'Sales Value (Total Billed)', 'N/A', 'Delaney, James', 'Alexander, WIlliam'], [
    ['Nov 2026', 'Nov 2026', '100', '90', '5', '5'], ['Dec 2026', 'Dec 2026', '110', '80', '', '30'], ['', '', '210', '170', '5', '35'],
  ])),
  day('New Doctors - Frederick (by first booking)', table(['Ref', 'Customer', 'First Booking', 'Cases (Total)', 'Sales Value (Total)'], [
    ['A9', 'A9 - , SMILE DENTAL', DAY, '2', '200'],
    ['A8', 'A8 - Brook, Ann', '2026-11-30', '1', '90'],
    ['', '', '', '3', '290'],
  ])),
]
gmailFetch.fetchEvidentEmailsInRange = async (q) => {
  const m = /subject:"([^"]+)"/.exec(q)
  return inbox.filter((x) => !m || x.subject.startsWith(m[1]))
}
gmailFetch.fetchEviSmartEmails = async () => []
gifRenderer.renderGoalBarsGif = async () => null

const s = require('../src/services/salesRepDailyReport')
const { doctorsOnlyCounts } = require('../src/services/evidentReport/evidentDay')
const text = (html) => html.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ')
const noDoctors = { doctors: [], totalCount: 0, submittedCount: 0, notSubmittedCount: 0 }
const FRED = 'frederick@aimdentallab.com'

test('Frederick gets a Daily Sales Report but stays off the dashboard and WhatsApp sales list', () => {
  assert.ok(s.DAILY_REPORT_SEND_EMAILS.includes(FRED))
  assert.ok(!s.DAILY_REPORT_REP_EMAILS.includes(FRED))
  assert.deepEqual(s.DOCTORS_ONLY_REPS[FRED], { key: 'fred', firstName: 'Frederick', monthTarget: 8, weekTarget: 2, newDoctorsKey: 'fredNewDoctors' })  // James Delaney was removed 2026-12-04: no report, dashboard goals or WhatsApp card.
  // Yoel Klein got the same doctors-only report 2026-12-08.
  assert.deepEqual(s.DAILY_REPORT_SEND_EMAILS, ['williama@aimdentallab.com', FRED, 'yoel@khdentallab.com'])
})

test('counts: month, week from Monday (into last month), and the day; unknown stays null', () => {
  const c = doctorsOnlyCounts({ current: [{ name: 'A', firstCaseIso: '2026-12-01' }, { name: 'B', firstCaseIso: DAY }], previous: [{ name: 'C', firstCaseIso: '2026-11-30' }, { name: 'D', firstCaseIso: '2026-11-20' }] }, DAY)
  assert.deepEqual([c.month, c.week, c.today, c.names], [2, 3, 1, ['A', 'B']])
  const u = doctorsOnlyCounts(null, DAY)
  assert.deepEqual([u.month, u.week, u.today], [null, null, null])
})

test('booked and billed are the day\'s rows with Frederick as salesperson; unbilled rows are not billed', async () => {
  inbox = fullDay()
  const d = await s.computeDailyStatsBySalesperson('fred', DAY)
  assert.deepEqual(d, { dailyBookedCount: 1, dailyBookedValue: 120, dailyBilledCount: 1, dailyBilledValue: 80 })
  inbox = []
  assert.equal((await s.computeDailyStatsBySalesperson('fred', DAY)).unavailable, true)
})

test('the report: new doctors bar of 8, no sales bar, today\'s cards, weekly pace of 2', async () => {
  inbox = fullDay()
  const { html, dailyStats } = await s.buildDailyReportHtml('Frederick Zareh', FRED, DAY, noDoctors, {})
  assert.ok(!dailyStats.unavailable)
  assert.deepEqual([dailyStats.dailyNewDoctors, dailyStats.doctorsThisWeek, dailyStats.weeklyDoctorsTarget], [1, 2, 2])
  const t = text(html)
  assert.match(t, /Daily Booked \$120\.00 1 case booked/)
  assert.match(t, /Daily Billed \$80\.00 1 case billed/)
  assert.match(t, /New Doctors Today 1 2\/2 this week/)
  assert.match(t, /1 of 8 doctors/)
  assert.doesNotMatch(t, /Monthly Sales|sales goal/i)
  assert.match(t, /cases with you as the salesperson in Evident/)
  assert.doesNotMatch(t, /assigned to you in the CRM/)
  assert.match(t, /No doctors assigned yet/)
  assert.doesNotMatch(html, /undefined|NaN/)
})

test('no Frederick report and no YTD Booked: unavailable, so the real send stops', async () => {
  // Other dates: the day's figures are cached per date.
  D = '2026-12-07'
  inbox = fullDay().filter((m) => !m.subject.startsWith('New Doctors'))
  const { dailyStats } = await s.buildDailyReportHtml('Frederick Zareh', FRED, D, noDoctors, {})
  assert.equal(dailyStats.unavailable, true)
})

test('no bookings under him yet (no Zareh column in YTD Booked): a real 0, and the report can go', async () => {
  D = '2026-12-08'
  inbox = [...fullDay().filter((m) => !m.subject.startsWith('New Doctors')),
    day('YTD Booked Cases - Nadine', table(['Ref', 'Customer Name', 'Cases (Total)', 'Sales Value (Total)', 'N/A', 'Delaney, James'], [['', '', '10', '1000', '990', '10']]))]
  const { html, dailyStats } = await s.buildDailyReportHtml('Frederick Zareh', FRED, D, noDoctors, {})
  assert.ok(!dailyStats.unavailable)
  assert.match(text(html), /0 of 8 doctors/)
})

test('reps with CRM doctors (William) keep the CRM wording', async () => {
  const { salesRepDailyReportEmail } = require('../src/services/email')
  const html = salesRepDailyReportEmail({ repName: 'James Delaney', dateLabel: 'x', dateStr: DAY, ...noDoctors, salesGoal: null, doctorsGoal: null, dailyStats: { dailyBookedValue: 1 } })
  assert.match(html, /assigned to you in the CRM/)
})
