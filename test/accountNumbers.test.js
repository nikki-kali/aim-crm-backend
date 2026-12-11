const test = require('node:test')
const assert = require('node:assert/strict')
const { nextNumberInSeries, assignAccountNumber } = require('../src/services/accountNumbers')

test('first number in an empty series', () => {
  assert.equal(nextNumberInSeries('A3', 101, []), 'A3101')
})

test('next = highest used + 1; gaps not filled; other series and odd codes ignored', () => {
  assert.equal(nextNumberInSeries('A3', 101, ['A3101', 'A3105', 'A3000', 'A31015', 'KH3102']), 'A3106')
  assert.equal(nextNumberInSeries('KH3', 101, ['KH3101', 'KH3102']), 'KH3103')
  assert.equal(nextNumberInSeries('A4', 101, ['A4161']), 'A4162')
})

test('a full series throws', () => {
  assert.throws(() => nextNumberInSeries('A3', 101, ['A3999']), /series A3 is full/)
})

// A fake transaction client. `lead` is the row the lead lookup returns,
// `series` the rep_account_series row (or null), `used` the codes already in
// use, `failUpdates` how many UPDATEs throw a unique-violation first.
function fakeQ({ lead, series = null, used = [], failUpdates = 0, usedAfterRetry = null }) {
  const calls = []
  let usedReads = 0
  const q = {
    calls,
    async query(sql, params = []) {
      calls.push({ sql, params })
      if (/FROM leads\b/i.test(sql) && /FOR UPDATE/i.test(sql)) return { rows: lead ? [lead] : [] }
      if (/FROM rep_account_series/i.test(sql)) return { rows: series ? [series] : [] }
      if (/pg_advisory_xact_lock/i.test(sql)) return { rows: [{}] }
      if (/UNION/i.test(sql)) {
        usedReads += 1
        const codes = usedReads > 1 && usedAfterRetry ? usedAfterRetry : used
        return { rows: codes.map((code) => ({ code })) }
      }
      if (/^\s*UPDATE leads/i.test(sql)) {
        if (failUpdates > 0) {
          failUpdates -= 1
          const err = new Error('duplicate key value violates unique constraint')
          err.code = '23505'
          throw err
        }
        return { rows: [{ evident_customer_code: params[0] }] }
      }
      return { rows: [] }
    },
  }
  return q
}

const LEAD = { id: 'l1', assigned_to: 'u1', brand: 'Aim Dental', evident_customer_code: null }

test('lead that already has a code keeps it and is not updated', async () => {
  const q = fakeQ({ lead: { ...LEAD, evident_customer_code: 'A3101' } })
  assert.deepEqual(await assignAccountNumber(q, 'l1'), { code: 'A3101', reason: 'already' })
  assert.ok(!q.calls.some((c) => /^\s*UPDATE/i.test(c.sql)))
})

test('no series for the rep and brand', async () => {
  const q = fakeQ({ lead: LEAD, series: null })
  assert.deepEqual(await assignAccountNumber(q, 'l1'), { code: null, reason: 'no-series' })
  assert.ok(!q.calls.some((c) => /^\s*UPDATE/i.test(c.sql)))
})

test('lead with no rep', async () => {
  const q = fakeQ({ lead: { ...LEAD, assigned_to: null } })
  assert.deepEqual(await assignAccountNumber(q, 'l1'), { code: null, reason: 'no-rep' })
})

test('happy path locks the series before reading used codes, then saves the number', async () => {
  const q = fakeQ({ lead: LEAD, series: { prefix: 'A3', first_number: 101 }, used: ['A3101', 'A3102'] })
  assert.deepEqual(await assignAccountNumber(q, 'l1'), { code: 'A3103', reason: 'assigned' })
  const lockAt = q.calls.findIndex((c) => /pg_advisory_xact_lock\(hashtext\(\$1\)\)/.test(c.sql))
  const usedAt = q.calls.findIndex((c) => /UNION/i.test(c.sql))
  assert.ok(lockAt >= 0 && lockAt < usedAt)
  assert.deepEqual(q.calls[lockAt].params, ['A3'])
  const upd = q.calls.find((c) => /^\s*UPDATE leads/i.test(c.sql))
  assert.deepEqual(upd.params, ['A3103', 'l1'])
})

test('a unique-violation re-reads used codes and retries once with the next number', async () => {
  const q = fakeQ({
    lead: LEAD,
    series: { prefix: 'A3', first_number: 101 },
    used: ['A3101'],
    usedAfterRetry: ['A3101', 'A3102'],
    failUpdates: 1,
  })
  assert.deepEqual(await assignAccountNumber(q, 'l1'), { code: 'A3103', reason: 'assigned' })
  assert.ok(q.calls.some((c) => /ROLLBACK TO SAVEPOINT/i.test(c.sql)))
})

test('a second unique-violation is thrown', async () => {
  const q = fakeQ({ lead: LEAD, series: { prefix: 'A3', first_number: 101 }, failUpdates: 2 })
  await assert.rejects(assignAccountNumber(q, 'l1'), (e) => e.code === '23505')
})
