// Switching reps off, and admins setting each rep's account-number series.
// Database stubbed; nothing real is written.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const express = require('express')
const jwt = require('jsonwebtoken')
const bcrypt = require('bcryptjs')
process.env.JWT_SECRET = 'users-series-test-secret'

const ADMIN = { id: 'admin-1', email: 'media@aimdentallab.com', name: 'Media', role: 'admin' }
const REP = { id: 'rep-1', email: 'williama@aimdentallab.com', name: 'William', role: 'sales_rep' }
const token = (u) => jwt.sign(u, process.env.JWT_SECRET)
const HASH = bcrypt.hashSync('right-password', 4)

const state = { users: [], series: [], calls: [] }
async function fakeQuery(sql, params = []) {
  state.calls.push({ sql, params })
  if (/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql)) return { rows: [] }
  if (/FROM users WHERE email = \$1/i.test(sql)) return { rows: state.users.filter((u) => u.email === params[0]) }
  if (/SELECT id, role FROM users WHERE id = \$1/i.test(sql)) return { rows: state.users.filter((u) => u.id === params[0]) }
  if (/^\s*UPDATE users SET active/i.test(sql)) {
    const u = state.users.find((x) => x.id === params[1])
    if (!u) return { rows: [] }
    u.active = params[0]
    return { rows: [{ id: u.id, email: u.email, name: u.name, role: u.role, active: u.active }] }
  }
  if (/^\s*DELETE FROM rep_account_series/i.test(sql)) { state.series = state.series.filter((s) => s.user_id !== params[0]); return { rows: [] } }
  if (/^\s*INSERT INTO rep_account_series/i.test(sql)) {
    if (state.series.some((s) => s.prefix === params[2])) { const e = new Error('dup'); e.code = '23505'; throw e }
    const row = { user_id: params[0], brand: params[1], prefix: params[2], first_number: params[3] }
    state.series.push(row)
    return { rows: [{ brand: row.brand, prefix: row.prefix, first_number: row.first_number }] }
  }
  if (/FROM rep_account_series WHERE user_id = \$1/i.test(sql)) return { rows: state.series.filter((s) => s.user_id === params[0]) }
  return { rows: [] }
}
const txClient = { query: fakeQuery, release() {} }
const dbPath = path.join(__dirname, '../src/config/db.js')
require.cache[require.resolve(dbPath)] = { id: dbPath, filename: dbPath, loaded: true, exports: { query: fakeQuery, connect: async () => txClient } }

const authRoute = require('../src/routes/auth')
const usersRoute = require('../src/routes/users')
const { resolveRepId } = require('../src/services/evidentCrmSync')

async function withServer(fn) {
  const app = express()
  app.use(express.json())
  app.use('/api/auth', authRoute)
  app.use('/api/users', usersRoute)
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)) })
  const base = `http://127.0.0.1:${server.address().port}/api`
  const call = async (method, url, user, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: `Bearer ${token(user)}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, body: await res.json() }
  }
  try { await fn(call) } finally { server.close() }
}

function reset() {
  state.users = [
    { ...REP, password_hash: HASH, active: true },
    { id: 'rep-9', email: 'james@aimdentallab.com', name: 'James', role: 'sales_rep', password_hash: HASH, active: false },
  ]
  state.series = []
  state.calls = []
}

test('login: a switched-off account is refused with a plain message; a wrong password still says invalid', async () => {
  reset()
  await withServer(async (call) => {
    const off = await call('POST', '/auth/login', null, { email: 'james@aimdentallab.com', password: 'right-password' })
    assert.equal(off.status, 401)
    assert.equal(off.body.error, 'This account is switched off')
    const wrong = await call('POST', '/auth/login', null, { email: 'james@aimdentallab.com', password: 'nope' })
    assert.equal(wrong.body.error, 'Invalid email or password')
    const ok = await call('POST', '/auth/login', null, { email: REP.email, password: 'right-password' })
    assert.equal(ok.status, 200)
  })
})

test('series: only admins; prefix must be A or KH plus one digit; first number 101–999', async () => {
  reset()
  await withServer(async (call) => {
    assert.equal((await call('PUT', '/users/rep-1/account-series', REP, [{ brand: 'Aim Dental', prefix: 'A3', first_number: 101 }])).status, 403)
    assert.equal((await call('GET', '/users/rep-1/account-series', REP)).status, 403)
    assert.equal((await call('PUT', '/users/rep-1/account-series', ADMIN, [{ brand: 'Aim Dental', prefix: 'A33', first_number: 101 }])).status, 400)
    assert.equal((await call('PUT', '/users/rep-1/account-series', ADMIN, [{ brand: 'Kings Highway', prefix: 'KH3', first_number: 100 }])).status, 400)
    assert.equal((await call('PUT', '/users/rep-1/account-series', ADMIN, [{ brand: 'Other', prefix: 'A3', first_number: 101 }])).status, 400)
    assert.equal((await call('PUT', '/users/rep-1/account-series', ADMIN, [
      { brand: 'Aim Dental', prefix: 'A3', first_number: 101 }, { brand: 'Aim Dental', prefix: 'A4', first_number: 101 },
    ])).status, 400, 'one series per brand')
    assert.equal(state.series.length, 0)
  })
})

test('series: saving replaces the rep\'s rows; a prefix another rep holds is a 409', async () => {
  reset()
  state.series.push({ user_id: 'rep-2', brand: 'Aim Dental', prefix: 'A4', first_number: 101 })
  await withServer(async (call) => {
    const r = await call('PUT', '/users/rep-1/account-series', ADMIN, [
      { brand: 'Aim Dental', prefix: 'a3', first_number: 101 }, { brand: 'Kings Highway', prefix: 'KH3', first_number: 103 },
    ])
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, [{ brand: 'Aim Dental', prefix: 'A3', first_number: 101 }, { brand: 'Kings Highway', prefix: 'KH3', first_number: 103 }])
    const g = await call('GET', '/users/rep-1/account-series', ADMIN)
    assert.equal(g.body.length, 2)
    const clash = await call('PUT', '/users/rep-1/account-series', ADMIN, [{ brand: 'Aim Dental', prefix: 'A4', first_number: 101 }])
    assert.equal(clash.status, 409)
    assert.ok(state.calls.some((c) => /ROLLBACK/.test(c.sql)))
  })
})

test('active switch: admin only, boolean only', async () => {
  reset()
  await withServer(async (call) => {
    assert.equal((await call('PUT', '/users/rep-1/active', REP, { active: false })).status, 403)
    assert.equal((await call('PUT', '/users/rep-1/active', ADMIN, { active: 'no' })).status, 400)
    const r = await call('PUT', '/users/rep-1/active', ADMIN, { active: false })
    assert.equal(r.status, 200)
    assert.equal(r.body.active, false)
    assert.equal((await call('PUT', '/users/nobody/active', ADMIN, { active: true })).status, 404)
  })
})

test('rep lists and the Evident sync skip switched-off reps', async () => {
  reset()
  await withServer(async (call) => {
    await call('GET', '/users/reps', REP)
  })
  assert.ok(state.calls.some((c) => /FROM users WHERE role IN \('staff','sales_rep'\) AND active/.test(c.sql)))
  const seen = []
  await resolveRepId('WILLIAM', { query: async (sql, params) => { seen.push(sql); return { rows: [] } } })
  assert.match(seen[0], /AND active/)
})
