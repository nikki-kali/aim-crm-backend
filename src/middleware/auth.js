const jwt = require('jsonwebtoken')
const db = require('../config/db')

// users.active (migration v43): a switched-off user is refused even with a
// sign-in token from before. Looked up at most once a minute per user; the
// Users page clears it right away when an admin flips the switch. A user with
// no row isn't blocked here (that's unchanged), and a database hiccup lets the
// request through rather than locking everyone out — the login check still holds.
const ACTIVE_TTL_MS = 60 * 1000
const activeCache = new Map() // user id -> { active, at }

async function isSwitchedOff(userId) {
  const hit = activeCache.get(userId)
  if (hit && Date.now() - hit.at < ACTIVE_TTL_MS) return hit.active === false
  try {
    const { rows } = await db.query('SELECT active FROM users WHERE id = $1', [userId])
    const active = rows[0] ? rows[0].active : null
    activeCache.set(userId, { active, at: Date.now() })
    return active === false
  } catch (err) {
    console.error('auth: active check failed', err.message)
    return false
  }
}

async function auth(req, res, next) {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'No token provided' })
  }
  const token = header.slice(7)
  let user
  try {
    user = jwt.verify(token, process.env.JWT_SECRET)
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' })
  }
  if (user && user.id && await isSwitchedOff(user.id)) {
    return res.status(401).json({ error: 'This account is switched off' })
  }
  req.user = user
  next()
}

auth.forgetActive = (userId) => activeCache.delete(userId)

module.exports = auth
