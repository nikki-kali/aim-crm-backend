// A switched-off user's existing sign-in stops working, not just new ones.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const jwt = require('jsonwebtoken')
process.env.JWT_SECRET = 'auth-active-test-secret'

const rows = new Map()
let queries = 0
const dbPath = path.join(__dirname, '../src/config/db.js')
require.cache[require.resolve(dbPath)] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: { query: async (sql, params) => { queries++; return { rows: rows.has(params[0]) ? [rows.get(params[0])] : [] } } },
}
const auth = require('../src/middleware/auth')

function run(user) {
  const req = { headers: { authorization: `Bearer ${jwt.sign(user, process.env.JWT_SECRET)}` } }
  return new Promise((resolve) => {
    const res = { status(c) { this.code = c; return this }, json(b) { resolve({ code: this.code, body: b }) } }
    auth(req, res, () => resolve({ code: 'next', user: req.user }))
  })
}

test('an active user passes; a switched-off one gets 401 with a plain message', async () => {
  rows.set('u1', { active: true })
  rows.set('u2', { active: false })
  assert.equal((await run({ id: 'u1', role: 'sales_rep' })).code, 'next')
  const off = await run({ id: 'u2', role: 'sales_rep' })
  assert.equal(off.code, 401)
  assert.equal(off.body.error, 'This account is switched off')
})

test('a user with no row (older tokens, other apps) is not blocked by this check', async () => {
  assert.equal((await run({ id: 'ghost', role: 'admin' })).code, 'next')
})

test('the active check is cached briefly so each request is not a query', async () => {
  rows.set('u3', { active: true })
  const before = queries
  await run({ id: 'u3', role: 'staff' })
  await run({ id: 'u3', role: 'staff' })
  assert.equal(queries - before, 1)
})
