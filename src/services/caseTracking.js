// Helpers for the public "Track Your Case" lookup (routes/trackCase.js) when
// the case is an Evident case (case_number "EVD-<ref>", kept in step with
// Evident by services/evidentCaseSync.js).
//
// Doctors know an Evident case by its plain number (10150), so that is what
// they type. Evident cases rarely carry the doctor's email or phone, so the
// "on file" check also accepts the practice's email or phone from clients
// (matched by Evident customer code). The response shows only Evident's own
// steps, not the CRM's longer stage list, so the page never ticks a step the
// lab never reported.

const EVIDENT_STAGES = ['Case Received', 'In Production', 'Ready to Ship', 'Shipped']

const STATUS_TO_PUBLIC = {
  Input: 'Case Received',
  New: 'Case Received',
  Arrived: 'In Production',
  Held: 'In Production',
  Complete: 'Ready to Ship',
  Sent: 'Shipped',
  Cancelled: 'Cancelled',
  Closed: 'Closed',
}

// For the few Evident cases whose Evident status is not known yet.
const CRM_STATUS_TO_PUBLIC = {
  'Case Received': 'Case Received',
  'In Production': 'In Production',
  'Ready for Dispatch': 'Ready to Ship',
  Completed: 'Closed',
}

// The step a case is at, as the tracking page and the sales rep app show it:
// Evident's own status when known, else the CRM's. null when neither is.
function publicStep(evidentStatus, crmStatus) {
  if (evidentStatus) return STATUS_TO_PUBLIC[evidentStatus] || 'In Production'
  if (crmStatus) return CRM_STATUS_TO_PUBLIC[crmStatus] || 'In Production'
  return null
}

const OPEN_PUBLIC = new Set(['Case Received', 'In Production', 'Ready to Ship'])

// Shown next to the planned ship date. One place to change it once Elizabeth
// confirms what Evident's "Last (Shipping)" date means.
const ESTIMATE_LABEL = 'Estimated completion'

const LAB_PHONE = '(718) 854-3900'

const NOTICES = {
  hold: `This case is on hold. Please call us at ${LAB_PHONE} so we can keep it moving.`,
  Cancelled: `This case was cancelled. If that's unexpected, call us at ${LAB_PHONE}.`,
  Closed: `This case is closed. For details, call us at ${LAB_PHONE}.`,
}

// A private link stops working this many days after the case leaves the lab.
const LINK_DAYS_AFTER_CLOSE = 60

// A case's tracking code: 10 characters a doctor can type ("K7Q2X-9XTM4"),
// also used in the private link. Letters that look like digits (I, L, O, U)
// are left out, and typed ones are read as the digit they look like. 32^10
// (about 10^15) codes, with lookups limited per computer and site-wide
// (routes/trackCase.js), so guessing one is not practical. Cases looked
// up before 2026-12-01 may still carry an older 22-character code; those
// links keep working.
const crypto = require('crypto')
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
function newTrackingToken() {
  const bytes = crypto.randomBytes(10)
  let code = ''
  for (const b of bytes) code += CODE_ALPHABET[b & 31]
  return code
}
const LEGACY_TOKEN = /^[A-Za-z0-9_-]{22}$/
const SHORT_CODE = /^[0-9A-HJKMNP-TV-Z]{10}$/

// What was typed or linked -> the stored code, or null.
function normalizeTrackingCode(input) {
  if (typeof input !== 'string') return null
  const t = input.trim()
  if (LEGACY_TOKEN.test(t)) return t
  const c = t.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  return SHORT_CODE.test(c) ? c : null
}
const isTrackingToken = (t) => normalizeTrackingCode(t) === t && t !== null
// "K7Q2X9XTM4" -> "K7Q2X-9XTM4" for showing; older long codes are not shown.
const formatTrackingCode = (code) => (typeof code === 'string' && SHORT_CODE.test(code) ? `${code.slice(0, 5)}-${code.slice(5)}` : null)

// "BRIAN, JUSTIN" -> "B.J." (in the order Evident lists the name). Enough for
// an office to tell its cases apart, without showing the patient's name.
function patientInitials(name) {
  const parts = String(name || '').split(/[\s,]+/).filter((p) => /^[A-Za-z]/.test(p)).slice(0, 3)
  return parts.length ? parts.map((p) => `${p[0].toUpperCase()}.`).join('') : null
}

// "10150", "#10150", "EVD-10150", "evd 10150" -> "10150"; anything else -> null.
function evidentRefFromInput(input) {
  const m = String(input || '').trim().match(/^(?:evd[-\s]?|#)?\s*(\d{3,7})$/i)
  return m ? m[1] : null
}

const digitsOnly = (v) => String(v || '').replace(/\D/g, '')

// Phone numbers match on their last 10 digits, so "+1 (718) 854-3900" and
// "7188543900" are the same number. Fewer than 7 digits never matches.
function phoneKey(v) {
  const d = digitsOnly(v)
  if (d.length < 7) return null
  return d.length > 10 ? d.slice(-10) : d
}

function contactMatches(input, { emails = [], phones = [] }) {
  const text = String(input || '').trim().toLowerCase()
  if (!text) return false
  if (text.includes('@')) return emails.some((e) => e && e.trim().toLowerCase() === text)
  const key = phoneKey(text)
  return !!key && phones.some((p) => phoneKey(p) === key)
}

// pg gives DATE columns back as JS Dates at local midnight; the page parses
// what it gets with new Date(), which would show a bare "2026-12-09" as Dec 8
// in New York. A local-noon timestamp shows the right day everywhere.
function pageDate(value) {
  if (!value) return null
  const s = value instanceof Date
    ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
    : String(value).slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T12:00:00` : null
}

const dayOf = (v) => (pageDate(v) || '').slice(0, 10) || null

// What the page shows for an Evident case. `row` is the cases row; `events`
// are its case_status_events rows (to_status, status_date), oldest first.
// `today` is YYYY-MM-DD (New York).
function evidentTrackingView(row, events = [], today) {
  const status = row.evident_status
    ? STATUS_TO_PUBLIC[row.evident_status] || 'In Production'
    : CRM_STATUS_TO_PUBLIC[row.status] || 'In Production'

  const at = {}
  const set = (stage, date) => { if (date && !at[stage]) at[stage] = date }
  set('Case Received', row.booked_on || row.arrived_on)
  set('In Production', row.arrived_on)
  for (const e of events) {
    const stage = STATUS_TO_PUBLIC[e.to_status]
    if (EVIDENT_STAGES.includes(stage)) at[stage] = e.status_date // latest wins
  }
  if (status === 'Shipped' && row.ship_date) at.Shipped = row.ship_date

  // Steps after the current one never carry a date (a case sent back to the
  // lab, for example, is "In Production" again).
  const reached = EVIDENT_STAGES.indexOf(status)
  const history = EVIDENT_STAGES
    .filter((stage, i) => at[stage] && (reached < 0 ? false : i <= reached))
    .map((stage) => ({ stage, changedAt: pageDate(at[stage]) }))

  // The planned ship date, only while the case is open and the date is
  // still ahead (a passed date would mislead).
  // Not while on hold: the date can't be trusted until the case moves again.
  const plan = dayOf(row.ship_date)
  const estCompletionDate = OPEN_PUBLIC.has(status) && row.evident_status !== 'Held' && plan && (!today || plan >= today) ? pageDate(plan) : null

  const onHold = row.evident_status === 'Held'
  return {
    caseNumber: row.evident_case_number,
    patientInitials: patientInitials(row.patient),
    status,
    dueDate: null, // Evident's due date is not available to us
    estCompletionDate,
    estimateLabel: ESTIMATE_LABEL,
    onHold,
    notice: onHold ? NOTICES.hold : NOTICES[status] || null,
    stages: EVIDENT_STAGES,
    history,
    pickup: null,
  }
}

// What a status email is about: the step plus whether it is on hold.
const stateKey = (view) => `${view.status}${view.onHold ? '|hold' : ''}`

// A closed case's link works for LINK_DAYS_AFTER_CLOSE days after it left
// the lab (or after its last sync, when no ship date is known).
function linkExpired(row, view, today) {
  if (OPEN_PUBLIC.has(view.status)) return false
  const closedOn = dayOf(row.ship_date) || dayOf(row.evident_synced_at) || dayOf(row.updated_at)
  if (!closedOn || !today) return false
  const ms = Date.parse(`${today}T00:00:00Z`) - Date.parse(`${closedOn}T00:00:00Z`)
  return ms > LINK_DAYS_AFTER_CLOSE * 86400000
}

module.exports = {
  EVIDENT_STAGES,
  publicStep,
  ESTIMATE_LABEL,
  LINK_DAYS_AFTER_CLOSE,
  evidentRefFromInput,
  contactMatches,
  phoneKey,
  pageDate,
  patientInitials,
  evidentTrackingView,
  stateKey,
  linkExpired,
  newTrackingToken,
  isTrackingToken,
  normalizeTrackingCode,
  formatTrackingCode,
}
