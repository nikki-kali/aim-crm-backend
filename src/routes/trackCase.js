const express = require('express')
const cors = require('cors')
const db = require('../config/db')
const rateLimiter = require('../middleware/rateLimiter')
const { STAGES } = require('../constants/caseStages')
const {
  evidentRefFromInput, contactMatches, evidentTrackingView, linkExpired,
  normalizeTrackingCode, formatTrackingCode,
} = require('../services/caseTracking')
const { CASE_FIELDS, subscribe, unsubscribe, ensureCaseTrackingCode, enabled: statusEmailsEnabled } = require('../services/caseStatusEmails')
const { requestVerification, verifyToken } = require('../services/emailVerification')
const { sendEmail } = require('../services/email')
const { todayEt } = require('../services/cronRuns')
const { siteForCode, siteOfRequest } = require('../services/trackSites')

const router = express.Router()

// Public endpoint for the marketing website's "Track Your Case" page — own
// permissive CORS + json parser, same pattern as webLeads.js, since it's
// called from the marketing site's origin, not the CRM's. Must be mounted
// in app.js BEFORE the global cors()/express.json(), for the same reason
// documented there.
router.use(cors())
router.use(express.json({ limit: '8kb' }))

function digitsOnly(value) {
  return (value || '').replace(/\D/g, '')
}

// Case numbers are sequential (AIM-2026-001, -002, ...), not random — so a
// lookup by case number alone would let anyone enumerate other practices'
// cases by trying nearby numbers. Requiring the email or phone on file as a
// second factor, and returning the exact same generic response whether the
// case number doesn't exist OR exists but the contact doesn't match, closes
// that off: a requester learns nothing about whether a given case number is
// valid.
const NOT_FOUND_MESSAGE =
  "We couldn't find a matching case. Double-check your case number and the email or phone number on file with us."
const LINK_MESSAGE =
  "This tracking link isn't working anymore. Look up the case with its number and the email or phone on file."

// --- Evident cases (case_number "EVD-<ref>") --------------------------------

// One Evident case with every email and phone on file for its practice.
async function loadEvidentCase(where, value) {
  const { rows } = await db.query(
    `SELECT ${CASE_FIELDS}, c.doctor_email, c.doctor_phone,
            COALESCE(array_agg(cl.email) FILTER (WHERE cl.email IS NOT NULL), '{}') AS client_emails,
            COALESCE(array_agg(cl.phone) FILTER (WHERE cl.phone IS NOT NULL), '{}') AS client_phones,
            ec.emails AS evident_emails, ec.phone AS evident_phone, ec.mobile AS evident_mobile
     FROM cases c
     LEFT JOIN clients cl ON (c.evident_customer_code IS NOT NULL AND cl.evident_customer_code = c.evident_customer_code)
                          OR (c.evident_customer_code IS NULL AND cl.doctor_name = c.client_name)
     LEFT JOIN evident_customers ec ON ec.code = c.evident_customer_code
     WHERE ${where} AND c.case_number LIKE 'EVD-%'
     GROUP BY c.id, ec.code`,
    [value]
  )
  return rows[0] || null
}

const onFile = (ev) => ({
  emails: [ev.doctor_email, ...ev.client_emails, ...(ev.evident_emails || [])],
  phones: [ev.doctor_phone, ...ev.client_phones, ev.evident_phone, ev.evident_mobile],
})

const ensureTrackingToken = (ev) => ensureCaseTrackingCode(ev)

// Each brand's page shows only its own cases: a KH case is never shown on the
// Aim site, nor an Aim case on the KH page (user, 2026-12-22). A case from the
// other brand gets the same "not found" answer as a wrong code.
const onRightSite = (ev, req) => siteForCode(ev.evident_customer_code) === siteOfRequest(req)

// What the page gets. `link` (the private code) only while the link is valid;
// `canSubscribe` only when status emails are on and the case is still open.
async function publicView(ev, { giveLink }) {
  const { rows: events } = await db.query(
    'SELECT to_status, status_date::text AS status_date FROM case_status_events WHERE case_id = $1 ORDER BY status_date, id',
    [ev.id]
  )
  const today = todayEt()
  const view = evidentTrackingView(ev, events, today)
  const expired = linkExpired(ev, view, today)
  if (giveLink && !expired) {
    view.link = await ensureTrackingToken(ev)
    view.code = formatTrackingCode(view.link)
  }
  view.canSubscribe = !!view.link && statusEmailsEnabled() && OPEN.has(view.status)
  return view
}

const OPEN = new Set(['Case Received', 'In Production', 'Ready to Ship'])
const evidentOn = () => process.env.TRACK_CASE_EVIDENT_ENABLED === 'true'
// emailVerification signs its tokens with EMAIL_VERIFICATION_SECRET; with it
// unset the signature is made with an empty key and anyone could forge one.
const codeProofsTrusted = () => (process.env.EMAIL_VERIFICATION_SECRET || '').length >= 16

// Site-wide cap on failed code lookups, on top of the per-computer limit.
// Past FAILED_LOOKUP_MAX misses in 10 minutes, networks that have missed
// recently are turned away, while doctors on other networks still get in.
// There is deliberately no "refuse everyone" ceiling: that would let anyone
// switch tracking off for all doctors, and with 10-character codes (about
// 10^15) guessing one stays impractical without it. Addresses are grouped by
// network (IPv4 /24, IPv6 /64) so one network counts once. req.ip is
// reliable here: app.js trusts only Render's one proxy hop.
const net = require('net')
const FAILED_LOOKUP_WINDOW_MS = 10 * 60 * 1000
const FAILED_LOOKUP_MAX = 200
const failedLookups = [] // { t, net }

// The 8 groups of an IPv6 address, written out in full ("2001:db8::1" ->
// 2001:0db8:0000:...:0001), or null.
function ipv6Groups(a) {
  const addr = a.split('%')[0]
  if (net.isIPv6(addr) !== true) return null
  let text = addr
  const v4 = text.match(/(\d+\.\d+\.\d+\.\d+)$/)
  if (v4) {
    const [p, q, r, s4] = v4[1].split('.').map(Number)
    text = text.slice(0, -v4[1].length) + `${((p << 8) | q).toString(16)}:${((r << 8) | s4).toString(16)}`
  }
  const [head, tail] = text.includes('::') ? text.split('::') : [text, null]
  const h = head ? head.split(':') : []
  const t = tail === null ? [] : (tail ? tail.split(':') : [])
  const groups = tail === null ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t]
  return groups.length === 8 ? groups.map((g) => g.toLowerCase().padStart(4, '0')) : null
}

function networkOf(ip) {
  const a = String(ip || '').trim()
  const v4 = a.replace(/^::ffff:/i, '')
  if (net.isIPv4(v4)) return v4.split('.').slice(0, 3).join('.')
  const groups = ipv6Groups(a)
  return groups ? groups.slice(0, 4).join(':') : 'unknown'
}
function tooManyFailedLookups(ip, now = Date.now()) {
  while (failedLookups.length && failedLookups[0].t < now - FAILED_LOOKUP_WINDOW_MS) failedLookups.shift()
  if (failedLookups.length < FAILED_LOOKUP_MAX) return false
  const n = networkOf(ip)
  return failedLookups.some((f) => f.net === n)
}
const noteFailedLookup = (ip, now = Date.now()) => failedLookups.push({ t: now, net: networkOf(ip) })

// GET /api/track-case/link/:token, the private link the website opens from
// ?c=<token>, and the tracking code a doctor types ("K7Q2-9XTM"). Read-only:
// it never sends or changes anything (email scanners open links).
router.get('/link/:token', rateLimiter({ windowMs: 10 * 60 * 1000, max: 60 }), async (req, res, next) => {
  try {
    if (tooManyFailedLookups(req.ip)) return res.status(429).json({ error: 'Too many lookups right now. Please try again in a few minutes.' })
    const token = normalizeTrackingCode(req.params.token)
    if (!evidentOn() || !token) { noteFailedLookup(req.ip); return res.status(404).json({ error: LINK_MESSAGE }) }
    const ev = await loadEvidentCase('c.tracking_token = $1', token)
    if (!ev || !onRightSite(ev, req)) { noteFailedLookup(req.ip); return res.status(404).json({ error: LINK_MESSAGE }) }
    const view = await publicView(ev, { giveLink: true })
    if (!view.link) return res.status(404).json({ error: LINK_MESSAGE })
    res.json(view)
  } catch (err) {
    next(err)
  }
})

// POST /api/track-case/subscribe { link, email, verifyToken? }
// Holding the private link is the proof of access to the case. The email must
// be one already on file for the practice, or confirmed with the 6-digit code
// (sent from here, confirmed at /api/verify-email/confirm), so nobody can sign
// someone else's inbox up.
router.post('/subscribe', rateLimiter({ windowMs: 10 * 60 * 1000, max: 10 }), async (req, res, next) => {
  try {
    const { email, verifyToken: proof } = req.body
    const link = normalizeTrackingCode(req.body.link)
    if (!statusEmailsEnabled() || !evidentOn()) return res.status(404).json({ error: 'Email updates are not available yet.' })
    if (!link) return res.status(404).json({ error: LINK_MESSAGE })
    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) || email.length > 254) {
      return res.status(400).json({ error: 'Enter a valid email address.' })
    }
    const ev = await loadEvidentCase('c.tracking_token = $1', link)
    if (!ev || !onRightSite(ev, req)) return res.status(404).json({ error: LINK_MESSAGE })
    const view = await publicView(ev, { giveLink: true })
    if (!view.link) return res.status(404).json({ error: LINK_MESSAGE })
    if (!OPEN.has(view.status)) return res.status(409).json({ error: 'This case has already left the lab, so there are no more updates to send.' })

    const known = onFile(ev).emails.some((e) => e && e.trim().toLowerCase() === email.trim().toLowerCase())
    if (!known && !(typeof proof === 'string' && codeProofsTrusted() && verifyToken(email, proof))) {
      // Without the signing secret a code proves nothing, so only on-file emails can sign up.
      if (!codeProofsTrusted()) return res.status(400).json({ error: 'Use the email address we have on file for your practice.' })
      await requestVerification(email, { force: true })
      return res.json({ codeRequired: true })
    }
    const result = await subscribe({ caseRow: ev, view, email, send: (msg) => sendEmail(msg) })
    res.json({ subscribed: true, already: result === 'already' })
  } catch (err) {
    next(err)
  }
})

// POST /api/track-case/unsubscribe { u } from the website's "Stop emails"
// button (the email's link only opens the page, so a scanner can't trigger it).
router.post('/unsubscribe', rateLimiter({ windowMs: 10 * 60 * 1000, max: 20 }), async (req, res, next) => {
  try {
    const ok = await unsubscribe(req.body.u)
    if (!ok) return res.status(404).json({ error: 'That unsubscribe link is not valid.' })
    res.json({ unsubscribed: true })
  } catch (err) {
    next(err)
  }
})

// Stricter than web-leads' rate limit (8/10min) since this endpoint's whole
// purpose is a lookup that must not be brute-forceable — still generous
// enough for a doctor's office fumbling a typo a few times.
router.post(
  '/',
  rateLimiter({ windowMs: 10 * 60 * 1000, max: 15 }),
  async (req, res, next) => {
    try {
      const { caseNumber, contact } = req.body
      if (typeof caseNumber !== 'string' || typeof contact !== 'string' || !caseNumber.trim() || !contact.trim()) {
        return res.status(400).json({ error: 'caseNumber and contact are required' })
      }

      // Evident cases, looked up by the plain Evident number. Off until
      // TRACK_CASE_EVIDENT_ENABLED is 'true' on Render; until then the
      // lookup works exactly as before.
      const evidentRef = evidentOn() ? evidentRefFromInput(caseNumber) : null
      if (evidentRef) {
        const ev = await loadEvidentCase('c.evident_case_number = $1', evidentRef)
        if (!ev || !onRightSite(ev, req) || !contactMatches(contact, onFile(ev))) return res.status(404).json({ error: NOT_FOUND_MESSAGE })
        return res.json(await publicView(ev, { giveLink: true }))
      }

      // Older CRM-only cases are all Aim's: not on the KH page.
      if (siteOfRequest(req) === 'KH') return res.status(404).json({ error: NOT_FOUND_MESSAGE })

      const { rows } = await db.query(
        `SELECT c.case_number, c.status, c.due_date, c.est_completion_date, c.doctor_email, c.doctor_phone, c.stage_history,
                l.pickup_status, l.created_at AS pickup_requested_at, l.pickup_dispatched_at,
                l.pickup_received_at, l.pickup_date, l.pickup_window
         FROM cases c
         LEFT JOIN leads l ON l.id = c.original_lead_id
         WHERE UPPER(c.case_number) = UPPER($1)`,
        [caseNumber.trim()]
      )
      const caseRow = rows[0]

      const contactInput = contact.trim().toLowerCase()
      const emailMatches = caseRow?.doctor_email && caseRow.doctor_email.trim().toLowerCase() === contactInput
      const phoneMatches =
        caseRow?.doctor_phone && digitsOnly(caseRow.doctor_phone).length > 0 &&
        digitsOnly(caseRow.doctor_phone) === digitsOnly(contact)

      if (!caseRow || !(emailMatches || phoneMatches)) {
        return res.status(404).json({ error: NOT_FOUND_MESSAGE })
      }

      // Only case-status fields go back to the browser — never doctor_email/
      // doctor_phone (the values used to verify the requester above) or
      // anything else from the leads table (practice contact info,
      // financials, etc.). stage_history is trimmed to stage + timestamp;
      // changed_by is an internal staff id and stays server-side. The pickup
      // block is the one deliberate exception: pickup_status/timestamps/
      // scheduled date+window carry no contact info, and this join only
      // exists at all when the case came from a Schedule Pickup lead
      // (original_lead_id set) — same join AIM-CRM's own internal Case
      // Detail timeline uses, just re-shaped for the public response.
      res.json({
        caseNumber: caseRow.case_number,
        status: caseRow.status,
        dueDate: caseRow.due_date,
        estCompletionDate: caseRow.est_completion_date,
        stages: STAGES,
        history: (caseRow.stage_history || []).map(({ stage, changed_at }) => ({ stage, changedAt: changed_at })),
        pickup: caseRow.pickup_status
          ? {
              status: caseRow.pickup_status,
              requestedAt: caseRow.pickup_requested_at,
              dispatchedAt: caseRow.pickup_dispatched_at,
              receivedAt: caseRow.pickup_received_at,
              scheduledDate: caseRow.pickup_date,
              scheduledWindow: caseRow.pickup_window,
            }
          : null,
      })
    } catch (err) {
      next(err)
    }
  }
)

module.exports = router
// For tests.
module.exports.failedLookupCap = { tooManyFailedLookups, noteFailedLookup, networkOf, FAILED_LOOKUP_MAX, FAILED_LOOKUP_WINDOW_MS }
