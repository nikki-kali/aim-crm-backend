// Face ID / fingerprint sign-in (passkeys). Mounted at /api/auth/passkey.
//
// Turning it on (signed in):   POST /register-options  →  POST /register
// Signing in with it (public): POST /login-options     →  POST /login
//
// The phone holds the private key behind Face ID / fingerprint; we keep only
// the public key (user_passkeys, migration v47). A passkey only works on the
// web address it was made on (e.g. crm.aimdentallab.com), which must be one of
// the FRONTEND_URL origins.
const crypto = require('crypto')
const express = require('express')
const jwt = require('jsonwebtoken')
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require('@simplewebauthn/server')
const db = require('../config/db')
const auth = require('../middleware/auth')
const rateLimiter = require('../middleware/rateLimiter')

const router = express.Router()
const RP_NAME = 'AIM Dental CRM'
const CHALLENGE_TTL_MS = 5 * 60 * 1000

// Origins a passkey may be made on / used from. WEBAUTHN_ORIGINS overrides;
// otherwise the CRM's own FRONTEND_URL list.
function allowedOrigins() {
  const list = (process.env.WEBAUTHN_ORIGINS || process.env.FRONTEND_URL || '')
    .split(',').map((o) => o.trim().replace(/\/$/, '')).filter((o) => o && o !== '*')
  return list
}

// The page asking must be one of ours; its host name is the passkey's "RP ID".
function relyingParty(req) {
  const origin = (req.headers.origin || '').replace(/\/$/, '')
  if (!origin || !allowedOrigins().includes(origin)) return null
  try { return { origin, rpID: new URL(origin).hostname } } catch { return null }
}

// One-time challenges, kept 5 minutes. In memory is fine for the single
// Render instance; after a restart the user just taps the button again.
const challenges = new Map()
function saveChallenge(key, value) {
  const now = Date.now()
  for (const [k, v] of challenges) if (v.expires < now) challenges.delete(k)
  challenges.set(key, { ...value, expires: now + CHALLENGE_TTL_MS })
}
function takeChallenge(key) {
  const entry = challenges.get(key)
  challenges.delete(key)
  if (!entry || entry.expires < Date.now()) return null
  return entry
}

function deviceLabel(ua = '') {
  if (/iPhone/i.test(ua)) return 'iPhone'
  if (/iPad/i.test(ua)) return 'iPad'
  if (/Android/i.test(ua)) return 'Android'
  if (/Macintosh/i.test(ua)) return 'Mac'
  if (/Windows/i.test(ua)) return 'Windows'
  return null
}

const limit = rateLimiter({ windowMs: 10 * 60 * 1000, max: 30 })

// ── Turn on quick sign-in (user is signed in with their password) ──────────

router.post('/register-options', auth, limit, async (req, res, next) => {
  try {
    const rp = relyingParty(req)
    if (!rp) return res.status(400).json({ error: 'Quick sign-in is not available on this address.' })

    const { rows } = await db.query(
      'SELECT credential_id, transports FROM user_passkeys WHERE user_id = $1',
      [req.user.id]
    )
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: rp.rpID,
      userID: new TextEncoder().encode(req.user.id),
      userName: req.user.email,
      userDisplayName: req.user.name || req.user.email,
      attestationType: 'none',
      excludeCredentials: rows.map((r) => ({ id: r.credential_id, transports: r.transports || undefined })),
      authenticatorSelection: {
        authenticatorAttachment: 'platform', // the phone's own Face ID / fingerprint
        residentKey: 'required',
        userVerification: 'required',
      },
    })
    saveChallenge(`reg:${req.user.id}`, { challenge: options.challenge, origin: rp.origin, rpID: rp.rpID })
    res.json(options)
  } catch (err) { next(err) }
})

router.post('/register', auth, limit, async (req, res, next) => {
  try {
    const pending = takeChallenge(`reg:${req.user.id}`)
    if (!pending) return res.status(400).json({ error: 'That took too long. Please try again.' })

    let verification
    try {
      verification = await verifyRegistrationResponse({
        response: req.body,
        expectedChallenge: pending.challenge,
        expectedOrigin: pending.origin,
        expectedRPID: pending.rpID,
        requireUserVerification: true,
      })
    } catch (e) {
      return res.status(400).json({ error: 'Could not turn on quick sign-in. Please try again.' })
    }
    if (!verification.verified || !verification.registrationInfo) {
      return res.status(400).json({ error: 'Could not turn on quick sign-in. Please try again.' })
    }

    const { credential } = verification.registrationInfo
    await db.query(
      `INSERT INTO user_passkeys (user_id, credential_id, public_key, counter, transports, device_label)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (credential_id) DO NOTHING`,
      [
        req.user.id,
        credential.id,
        Buffer.from(credential.publicKey).toString('base64url'),
        credential.counter || 0,
        credential.transports || null,
        deviceLabel(req.headers['user-agent']),
      ]
    )
    res.json({ ok: true })
  } catch (err) { next(err) }
})

// ── Sign in with Face ID / fingerprint (public) ────────────────────────────

router.post('/login-options', limit, async (req, res, next) => {
  try {
    const rp = relyingParty(req)
    if (!rp) return res.status(400).json({ error: 'Quick sign-in is not available on this address.' })

    const options = await generateAuthenticationOptions({
      rpID: rp.rpID,
      userVerification: 'required',
      allowCredentials: [], // the phone offers whichever passkey it has for this site
    })
    const flowId = crypto.randomUUID()
    saveChallenge(`auth:${flowId}`, { challenge: options.challenge, origin: rp.origin, rpID: rp.rpID })
    res.json({ flowId, options })
  } catch (err) { next(err) }
})

router.post('/login', limit, async (req, res, next) => {
  try {
    const { flowId, response } = req.body || {}
    const pending = flowId ? takeChallenge(`auth:${flowId}`) : null
    if (!pending) return res.status(400).json({ error: 'That took too long. Please try again.' })
    if (!response || typeof response.id !== 'string') {
      return res.status(400).json({ error: 'Quick sign-in failed. Please use your password.' })
    }

    const { rows } = await db.query(
      `SELECT p.id AS passkey_id, p.credential_id, p.public_key, p.counter, p.transports,
              u.id, u.email, u.name, u.role, u.active
         FROM user_passkeys p JOIN users u ON u.id = p.user_id
        WHERE p.credential_id = $1`,
      [response.id]
    )
    const row = rows[0]
    if (!row) {
      return res.status(401).json({ error: 'Quick sign-in is not set up for this phone anymore. Please use your password.', code: 'passkey_unknown' })
    }

    let verification
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: pending.challenge,
        expectedOrigin: pending.origin,
        expectedRPID: pending.rpID,
        requireUserVerification: true,
        credential: {
          id: row.credential_id,
          publicKey: new Uint8Array(Buffer.from(row.public_key, 'base64url')),
          counter: Number(row.counter) || 0,
          transports: row.transports || undefined,
        },
      })
    } catch (e) {
      return res.status(401).json({ error: 'Quick sign-in failed. Please use your password.' })
    }
    if (!verification.verified) {
      return res.status(401).json({ error: 'Quick sign-in failed. Please use your password.' })
    }
    // Checked after the passkey, same as the password sign-in.
    if (row.active === false) return res.status(401).json({ error: 'This account is switched off' })

    await db.query(
      'UPDATE user_passkeys SET counter = $1, last_used_at = NOW() WHERE id = $2',
      [verification.authenticationInfo.newCounter || 0, row.passkey_id]
    )

    // A Face ID / fingerprint sign-in is on the user's own phone, so it gets
    // the "Keep me signed in" length.
    const payload = { id: row.id, email: row.email, name: row.name, role: row.role }
    const token = jwt.sign(payload, process.env.JWT_SECRET, {
      expiresIn: process.env.JWT_REMEMBER_EXPIRY || '30d',
    })
    res.json({ token, user: payload })
  } catch (err) { next(err) }
})

module.exports = router
