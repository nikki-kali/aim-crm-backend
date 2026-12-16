const { test } = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')
const { sendContactOwnerEmail } = require('../src/services/contactOwnerEmail')
const router = require('../src/routes/cron')

const MAIL = { subject: 'Your GNYDM show contacts', html: '<p>Hi</p>' }
function deps(over = {}) {
  const calls = { sent: [], claimed: [], released: [] }
  return { calls, d: { today: '2026-12-16', send: async (m) => { calls.sent.push(m) }, claim: async (...a) => { calls.claimed.push(a); return true }, release: async (...a) => { calls.released.push(a) }, ...over } }
}

test('each owner gets their own email: bcc execassistant and media, replies to media, Melanie cc only for Yoel', async () => {
  const expected = { Usher: 'ushyklein8@gmail.com', Yoel: 'yoel@khdentallab.com', Stephen: 'stephenm@aimdentallab.com', Frederick: 'frederick@aimdentallab.com' }
  for (const [owner, to] of Object.entries(expected)) {
    const { d, calls } = deps()
    assert.equal(await sendContactOwnerEmail({ owner, ...MAIL }, d), 'sent')
    const [m] = calls.sent
    assert.deepEqual(m.to, [to])
    assert.deepEqual(m.cc, owner === 'Yoel' ? ['melai.rom@gmail.com'] : undefined)
    assert.deepEqual(m.bcc, ['execassistant@aimdentallab.com', 'media@aimdentallab.com'])
    assert.equal(m.replyTo, 'media@aimdentallab.com')
  }
})

test('sent at most once a day, and not at all when that cannot be recorded', async () => {
  const { d, calls } = deps({ claim: async (job, day, source, q, opts) => { assert.equal(opts.failOpen, false); return false } })
  assert.equal(await sendContactOwnerEmail({ owner: 'Usher', ...MAIL }, d), 'already-sent')
  assert.equal(calls.sent.length, 0)
})

test('a failed send can be retried the same day', async () => {
  const { d, calls } = deps({ send: async () => { throw new Error('down') } })
  await assert.rejects(sendContactOwnerEmail({ owner: 'Usher', ...MAIL }, d), /down/)
  assert.deepEqual(calls.released, [['contact-owner-usher', '2026-12-16']])
})

test('a preview goes to media only and does not use up the day', async () => {
  const { d, calls } = deps()
  assert.equal(await sendContactOwnerEmail({ owner: 'Yoel', ...MAIL, preview: true }, d), 'preview')
  assert.deepEqual(calls.sent[0].to, ['media@aimdentallab.com'])
  assert.equal(calls.sent[0].cc || calls.sent[0].bcc, undefined)
  assert.equal(calls.claimed.length, 0)
})

test('anyone who is not one of the four is refused', async () => {
  for (const owner of ['someone@example.com', 'constructor', undefined]) {
    const { d, calls } = deps()
    await assert.rejects(sendContactOwnerEmail({ owner, ...MAIL }, d), { status: 400 })
    assert.equal(calls.sent.length, 0)
  }
})

test('the route needs its own secret; the timers\' secret does not open it', async () => {
  const app = express().use(express.json()).use('/api/cron', router)
  const server = app.listen(0)
  const original = router.contactOwnerDeps.send
  const before = { o: process.env.CONTACT_OWNER_EMAIL_SECRET, c: process.env.CRON_SECRET }
  const got = []
  router.contactOwnerDeps.send = async (m) => { got.push(m); return 'sent' }
  const post = (headers) => fetch(`http://127.0.0.1:${server.address().port}/api/cron/contact-owner-email`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ owner: 'Usher', ...MAIL }) })
  try {
    process.env.CRON_SECRET = 'timer-secret'
    delete process.env.CONTACT_OWNER_EMAIL_SECRET
    assert.equal((await post({ 'x-owner-secret': 'owner-secret' })).status, 503)
    process.env.CONTACT_OWNER_EMAIL_SECRET = 'owner-secret'
    assert.equal((await post({ 'x-cron-secret': 'timer-secret' })).status, 401)
    assert.equal(got.length, 0)
    const ok = await post({ 'x-owner-secret': 'owner-secret' })
    assert.deepEqual([ok.status, await ok.json()], [200, { outcome: 'sent' }])
    assert.equal(got[0].owner, 'Usher')
  } finally {
    router.contactOwnerDeps.send = original
    for (const [k, v] of [['CONTACT_OWNER_EMAIL_SECRET', before.o], ['CRON_SECRET', before.c]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    server.close()
  }
})
