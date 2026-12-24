const express = require('express')
const bcrypt = require('bcryptjs')
const jwt = require('jsonwebtoken')
const db = require('../config/db')
const auth = require('../middleware/auth')

const router = express.Router()

// Face ID / fingerprint sign-in (passkeys): /api/auth/passkey/*
router.use('/passkey', require('./passkeys'))

// POST /api/auth/login
router.post('/login', async (req, res, next) => {
  try {
    const { email, password, remember } = req.body
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' })
    }

    const { rows } = await db.query(
      'SELECT id, email, name, role, password_hash, active FROM users WHERE email = $1',
      [email.toLowerCase().trim()]
    )
    const user = rows[0]
    if (!user) return res.status(401).json({ error: 'Invalid email or password' })

    const valid = await bcrypt.compare(password, user.password_hash)
    if (!valid) return res.status(401).json({ error: 'Invalid email or password' })
    // Checked after the password, so it says nothing to someone guessing.
    if (user.active === false) return res.status(401).json({ error: 'This account is switched off' })

    const payload = { id: user.id, email: user.email, name: user.name, role: user.role }
    // "Keep me signed in" on the sign-in page asks for a longer sign-in on that
    // device. Switching the user off on the Users page still blocks it within
    // a minute (middleware/auth.js), so a lost phone can be cut off.
    const expiresIn = remember === true
      ? (process.env.JWT_REMEMBER_EXPIRY || '30d')
      : (process.env.JWT_EXPIRY || '24h')
    const token = jwt.sign(payload, process.env.JWT_SECRET, { expiresIn })

    res.json({ token, user: payload })
  } catch (err) {
    next(err)
  }
})

// GET /api/auth/me — returns full profile including avatar
router.get('/me', auth, async (req, res, next) => {
  try {
    const { rows } = await db.query('SELECT avatar FROM users WHERE id=$1', [req.user.id])
    res.json({ user: { ...req.user, avatar: rows[0]?.avatar || null } })
  } catch (err) { next(err) }
})

module.exports = router
