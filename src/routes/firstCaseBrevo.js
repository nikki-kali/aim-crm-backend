const express = require('express')
const auth = require('../middleware/auth')
const requireAdmin = require('../middleware/requireAdmin')
const { checkKey, pushFirstCases, enabled } = require('../services/firstCaseBrevo')
const { todayEt } = require('../services/cronRuns')

const router = express.Router()

// GET /api/first-case-brevo/check (admin): read-only. Whether the media@
// Brevo key works and which lists it sees, plus who the next morning run
// would add. Writes nothing to Brevo or the CRM.
router.get('/first-case-brevo/check', auth, requireAdmin, async (req, res, next) => {
  try {
    const key = await checkKey()
    let preview = null
    try {
      const r = await pushFirstCases({ today: todayEt(), apply: false })
      const brief = (a) => ({ code: a.code, name: a.name, firstBooked: a.firstBooked, brand: a.brand, emails: a.emails.length, why: a.why })
      preview = { wouldAdd: r.added.map(brief), waiting: r.waiting.map(brief) }
    } catch (err) {
      preview = { error: err.message }
    }
    res.json({ enabled: enabled(), key, preview })
  } catch (err) {
    next(err)
  }
})

module.exports = router
