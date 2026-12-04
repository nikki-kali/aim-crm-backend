const test = require('node:test')
const assert = require('node:assert/strict')
const { runBookedWipDaily, BOOKED_WIP_DAILY_TO } = require('../src/jobs/bookedWipSummary')
const cron = require('../src/routes/cron')

const fullAgg = {
  runDate: '2026-12-03',
  eviSmart: { dailyBilledValue: 6081.88, mtdBilledValue: 11858 },
  labTotals: {
    newJobs: { day: { value: 9280, count: 102, source: 'report113' }, mtd: { value: 24415, count: 272, source: 'report12' } },
    inLab: { thisMonth: 47385, nextMonth: 2081, count: 484 },
    onHold: { value: 1884, count: 28 },
  },
}

function deps(agg, sendResult = { sent: true }) {
  const calls = { sent: [], alerts: [] }
  return {
    calls,
    build: async () => ({ aggregate: agg, messages: [] }),
    send: async (a) => { calls.sent.push(a.runDate); return sendResult },
    alertApprover: async (reason) => { calls.alerts.push(reason) },
  }
}

test('Melanie is the only recipient of the daily table', () => {
  assert.deepEqual(BOOKED_WIP_DAILY_TO, ['melairom@gmail.com'])
})

test('a full day of figures is sent, with no alert', async () => {
  const d = deps(fullAgg)
  assert.equal(await runBookedWipDaily(d), 'sent')
  assert.deepEqual(d.calls.sent, ['2026-12-03'])
  assert.deepEqual(d.calls.alerts, [])
})

test('missing figures: nothing goes to Melanie, the approver is told which', async () => {
  const d = deps({ runDate: '2026-12-03', labTotals: null })
  assert.equal(await runBookedWipDaily(d), 'missing-figures')
  assert.deepEqual(d.calls.sent, [])
  assert.match(d.calls.alerts[0], /NOT sent to Melanie: Daily Total Booked Cases, MTD Booked Cases, MTD Sales \(Work in Progress\) missing/)
})

test('a failed send alerts the approver', async () => {
  const d = deps(fullAgg, { sent: false, reason: 'quota' })
  assert.equal(await runBookedWipDaily(d), 'failed')
  assert.match(d.calls.alerts[0], /quota/)
})

test('the 5 PM timer can start it', () => {
  assert.equal(typeof cron.JOBS['booked-wip-summary'], 'function')
})
