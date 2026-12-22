const test = require('node:test')
const assert = require('node:assert/strict')
const ts = require('../src/services/trackSites')

test('brand of a case code and of a request brand', () => {
  assert.equal(ts.siteForCode('KH2101'), 'KH')
  assert.equal(ts.siteForCode(' kh3101'), 'KH')
  assert.equal(ts.siteForCode('A1304'), 'AIM')
  assert.equal(ts.siteForCode(null), 'AIM')
  assert.equal(ts.siteForBrand('Kings Highway'), 'KH')
  assert.equal(ts.siteForBrand('Aim Dental'), 'AIM')
})

test('which page a request came from', () => {
  const req = (headers) => ({ get: (h) => headers[h.toLowerCase()] })
  assert.equal(ts.siteOfRequest(req({ origin: 'https://kh-pickup-scheduler.vercel.app' })), 'KH')
  assert.equal(ts.siteOfRequest(req({ origin: 'https://kh-pickup-scheduler-git-main-adk-project.vercel.app' })), 'KH')
  assert.equal(ts.siteOfRequest(req({ origin: 'https://www.khdentallab.com' })), 'KH')
  assert.equal(ts.siteOfRequest(req({ referer: 'https://kh-pickup-scheduler.vercel.app/track-case?c=X' })), 'KH')
  assert.equal(ts.siteOfRequest(req({ origin: 'https://aimdentallab.com' })), 'AIM')
  assert.equal(ts.siteOfRequest(req({ origin: 'https://evil-kh-pickup-scheduler.vercel.app' })), 'AIM')
  assert.equal(ts.siteOfRequest(req({ origin: 'https://khdentallab.com.evil.com' })), 'AIM')
  assert.equal(ts.siteOfRequest(req({})), 'AIM')
  assert.equal(ts.siteOfRequest(req({ origin: 'http://localhost:5174' }), { KH_SITE_ORIGINS: 'http://localhost:5174' }), 'KH')
})

test('page addresses as shown in emails', () => {
  assert.equal(ts.urlLabel('AIM'), 'aimdentallab.com/track-case')
  assert.equal(ts.urlLabel('KH'), 'kh-pickup-scheduler.vercel.app/track-case')
})

test('KH tracking waits for KH_TRACKING_ENABLED', async () => {
  const tr = require('../src/services/caseTrackingRequests')
  const cs = require('../src/services/caseStatusEmails')
  const run = async () => {
    let a = ''
    let b = ''
    await tr.findNewCases('2026-12-22', async (s) => { a = s; return { rows: [] } })
    await cs.notifyCaseSubscribers({ today: '2026-12-22', send: async () => {}, query: async (s) => { b = s; return { rows: [] } } })
    return { a, b }
  }
  const before = process.env.KH_TRACKING_ENABLED
  try {
    delete process.env.KH_TRACKING_ENABLED
    let r = await run()
    assert.equal(tr.trackingAllowedFor('Kings Highway'), false)
    assert.equal(tr.trackingAllowedFor('Aim Dental'), true)
    assert.match(r.a, /r\.brand <> 'Kings Highway'/)
    assert.match(r.b, /NOT ILIKE 'KH%'/)
    process.env.KH_TRACKING_ENABLED = 'true'
    r = await run()
    assert.equal(tr.trackingAllowedFor('Kings Highway'), true)
    assert.doesNotMatch(r.a, /r\.brand <> 'Kings Highway'/)
    assert.doesNotMatch(r.b, /NOT ILIKE 'KH%'/)
  } finally {
    if (before === undefined) delete process.env.KH_TRACKING_ENABLED
    else process.env.KH_TRACKING_ENABLED = before
  }
})
