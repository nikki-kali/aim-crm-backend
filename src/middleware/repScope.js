// Sales rep app scoping: every /api/rep route works on one rep's data.
// A sales rep always gets their own (or, for a rep who shares another rep's
// leads, that rep's: see utils/roles.js); an admin names the rep with ?rep_id=.
const { leadOwnerId } = require('../utils/roles')

function repScope(req, res, next) {
  const role = req.user && req.user.role
  if (role === 'sales_rep') {
    req.repId = leadOwnerId(req.user)
    return next()
  }
  if (role === 'admin') {
    if (!req.query.rep_id) return res.status(400).json({ error: 'rep_id is required' })
    req.repId = String(req.query.rep_id)
    return next()
  }
  return res.status(403).json({ error: 'The sales rep app is for sales reps only' })
}

module.exports = repScope
