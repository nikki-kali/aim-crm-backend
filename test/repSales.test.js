const test = require('node:test')
const assert = require('node:assert/strict')
const { resolveRange, summarizeByDoctor, round2 } = require('../src/services/repSales')

test('resolveRange: this month to date is flagged; a past month is not', () => {
  assert.deepEqual(resolveRange('2026-12-01', '2026-12-11', '2026-12-11'), { from: '2026-12-01', to: '2026-12-11', isThisMonth: true })
  assert.equal(resolveRange('2026-11-01', '2026-11-30', '2026-12-11').isThisMonth, false)
})

test('resolveRange: bad ranges are a 400', () => {
  assert.throws(() => resolveRange('2026-12-10', '2026-12-01', '2026-12-11'), (e) => e.status === 400)
  assert.throws(() => resolveRange('2025-01-01', '2026-12-11', '2026-12-11'), (e) => e.status === 400)
  assert.throws(() => resolveRange('12/01/2026', '2026-12-11', '2026-12-11'), (e) => e.status === 400)
  assert.throws(() => resolveRange('2026-02-30', '2026-03-01', '2026-12-11'), (e) => e.status === 400)
})

test('resolveRange: missing dates default to this month to date', () => {
  assert.deepEqual(resolveRange(undefined, '', '2026-12-11'), { from: '2026-12-01', to: '2026-12-11', isThisMonth: true })
})

test('summarizeByDoctor: totals per doctor to the cent, biggest first', () => {
  assert.deepEqual(
    summarizeByDoctor([{ doctor_name: 'A', amount: '10.005' }, { doctor_name: 'B', amount: 20 }, { doctor_name: 'A', amount: 1 }]),
    { total: 31.01, byDoctor: [{ doctor_name: 'B', amount: 20 }, { doctor_name: 'A', amount: 11.01 }] },
  )
  assert.deepEqual(summarizeByDoctor([]), { total: 0, byDoctor: [] })
  assert.equal(round2(0.1 + 0.2), 0.3)
})
