const express = require('express')
const bcrypt = require('bcryptjs')
const db = require('../config/db')
const auth = require('../middleware/auth')
const requireAdmin = require('../middleware/requireAdmin')

const router = express.Router()

// GET /api/users/reps — staff + sales_rep users, available to all authenticated users (for assign dropdowns)
router.get('/reps', auth, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      "SELECT id, name, email, avatar FROM users WHERE role IN ('staff','sales_rep') AND active ORDER BY name"
    )
    res.json(rows)
  } catch (err) { next(err) }
})

// PUT /api/users/me/avatar — upload own profile photo (base64)
router.put('/me/avatar', auth, async (req, res, next) => {
  try {
    const { avatar } = req.body
    if (!avatar || !avatar.startsWith('data:image/')) {
      return res.status(400).json({ error: 'Invalid image data' })
    }
    if (avatar.length > 150000) {
      return res.status(400).json({ error: 'Image too large — please use a smaller photo' })
    }
    const { rows } = await db.query(
      'UPDATE users SET avatar=$1 WHERE id=$2 RETURNING avatar',
      [avatar, req.user.id]
    )
    res.json({ avatar: rows[0].avatar })
  } catch (err) { next(err) }
})

router.get('/', auth, requireAdmin, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      'SELECT id, email, name, role, avatar, created_at, active FROM users ORDER BY created_at'
    )
    res.json(rows)
  } catch (err) { next(err) }
})

router.post('/', auth, requireAdmin, async (req, res, next) => {
  try {
    const { email, password, name, role } = req.body
    if (!email || !password) return res.status(400).json({ error: 'Email and password are required' })
    const hash = await bcrypt.hash(password, 12)
    const { rows } = await db.query(
      'INSERT INTO users (email, password_hash, name, role) VALUES ($1,$2,$3,$4) RETURNING id, email, name, role',
      [email.toLowerCase().trim(), hash, name || '', role || 'staff']
    )
    res.status(201).json(rows[0])
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Email already exists' })
    next(err)
  }
})

router.put('/:id', auth, requireAdmin, async (req, res, next) => {
  try {
    const { name, role, password } = req.body
    if (password) {
      const hash = await bcrypt.hash(password, 12)
      await db.query('UPDATE users SET password_hash=$1 WHERE id=$2', [hash, req.params.id])
    }
    const { rows } = await db.query(
      'UPDATE users SET name=$1, role=$2 WHERE id=$3 RETURNING id, email, name, role',
      [name, role, req.params.id]
    )
    if (!rows[0]) return res.status(404).json({ error: 'User not found' })
    res.json(rows[0])
  } catch (err) { next(err) }
})

router.delete('/:id', auth, requireAdmin, async (req, res, next) => {
  try {
    if (req.user.id === req.params.id) return res.status(400).json({ error: 'Cannot delete yourself' })
    await db.query('DELETE FROM users WHERE id=$1', [req.params.id])
    res.json({ success: true })
  } catch (err) { next(err) }
})

// ── Sales rep app: account-number series and switching reps off ─────────────

const SERIES_BRANDS = ['Aim Dental', 'Kings Highway']

// GET /api/users/:id/account-series
router.get('/:id/account-series', auth, requireAdmin, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      'SELECT brand, prefix, first_number FROM rep_account_series WHERE user_id = $1 ORDER BY brand',
      [req.params.id]
    )
    res.json(rows)
  } catch (err) { next(err) }
})

// PUT /api/users/:id/account-series — body [{ brand, prefix, first_number }],
// one per brand at most; replaces the rep's series. Prefix is A or KH plus
// one digit (A3 -> A3101, A3102, ...).
router.put('/:id/account-series', auth, requireAdmin, async (req, res, next) => {
  const list = Array.isArray(req.body) ? req.body : null
  if (!list) return res.status(400).json({ error: 'Send a list of series' })
  const clean = []
  for (const s of list) {
    const prefix = String((s && s.prefix) || '').trim().toUpperCase()
    const first = Number(s && s.first_number)
    if (!SERIES_BRANDS.includes(s && s.brand)) return res.status(400).json({ error: 'Brand must be Aim Dental or Kings Highway' })
    if (!/^(A|KH)\d$/.test(prefix)) return res.status(400).json({ error: `"${prefix}" isn't a series: use A or KH plus one digit, like A3 or KH3` })
    if (!Number.isInteger(first) || first < 101 || first > 999) return res.status(400).json({ error: 'First number must be between 101 and 999' })
    if (clean.some((c) => c.brand === s.brand)) return res.status(400).json({ error: 'One series per brand' })
    clean.push({ brand: s.brand, prefix, first_number: first })
  }
  let client
  try {
    const { rows: [user] } = await db.query('SELECT id, role FROM users WHERE id = $1', [req.params.id])
    if (!user) return res.status(404).json({ error: 'User not found' })
    client = await db.connect()
    await client.query('BEGIN')
    await client.query('DELETE FROM rep_account_series WHERE user_id = $1', [user.id])
    const saved = []
    for (const s of clean) {
      const { rows } = await client.query(
        'INSERT INTO rep_account_series (user_id, brand, prefix, first_number) VALUES ($1, $2, $3, $4) RETURNING brand, prefix, first_number',
        [user.id, s.brand, s.prefix, s.first_number]
      )
      saved.push(rows[0])
    }
    await client.query('COMMIT')
    res.json(saved)
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {})
    if (err.code === '23505') return res.status(409).json({ error: 'That series is already another rep\'s' })
    next(err)
  } finally {
    if (client) client.release()
  }
})

// PUT /api/users/:id/active — body { active: boolean }. A switched-off user
// can't sign in and drops out of rep lists; their history stays.
router.put('/:id/active', auth, requireAdmin, async (req, res, next) => {
  try {
    if (typeof (req.body && req.body.active) !== 'boolean') return res.status(400).json({ error: 'active must be true or false' })
    if (req.params.id === req.user.id && req.body.active === false) return res.status(400).json({ error: 'You can\'t switch yourself off' })
    const { rows } = await db.query(
      'UPDATE users SET active = $1 WHERE id = $2 RETURNING id, email, name, role, active',
      [req.body.active, req.params.id]
    )
    if (!rows[0]) return res.status(404).json({ error: 'User not found' })
    auth.forgetActive(rows[0].id)
    res.json(rows[0])
  } catch (err) { next(err) }
})

module.exports = router
