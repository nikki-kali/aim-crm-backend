// Opt-in case status emails for Evident cases. A doctor's office asks for
// updates on the website's Track Your Case page (routes/trackCase.js); after
// each daily Evident sync (jobs/evidentCrmSync.js) every subscribed case whose
// step or hold state changed gets one email. Nothing is sent unless
// CASE_STATUS_EMAILS_ENABLED is 'true'.
const crypto = require('crypto')
const db = require('../config/db')
const { evidentTrackingView, stateKey, linkExpired, newTrackingToken, formatTrackingCode } = require('./caseTracking')

const TRACK_PAGE_URL = process.env.TRACK_PAGE_URL || 'https://aimdentallab.com/track-case'

const enabled = () => process.env.CASE_STATUS_EMAILS_ENABLED === 'true'

// Kings Highway cases get no status emails for now (user, 2026-12-22): KH
// must never be sent to the Aim website to track cases, and khdentallab.com
// has no tracking page yet. Subscriptions are kept, not cancelled, so they
// can resume once KH has its own page.
const KH_PAUSED_SQL = `AND coalesce(c.evident_customer_code, '') NOT ILIKE 'KH%'
       AND NOT EXISTS (SELECT 1 FROM tracking_requests tr WHERE tr.id = s.request_id AND tr.brand = 'Kings Highway')`

const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

const longDate = (pageDate) => {
  if (!pageDate) return null
  const [y, m, d] = pageDate.slice(0, 10).split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}

const caseLink = (token) => `${TRACK_PAGE_URL}?c=${encodeURIComponent(token)}`
const unsubscribeLink = (token, unsub) => `${caseLink(token)}&u=${encodeURIComponent(unsub)}`

const labName = (code) => (/^KH/i.test(code || '') ? 'Kings Highway Dental Lab' : 'AIM Dental Laboratory')

function subjectFor(view) {
  const n = `Case ${view.caseNumber}`
  if (view.onHold) return `${n} is on hold`
  if (view.status === 'Shipped') return `${n} has shipped`
  if (view.status === 'Ready to Ship') return `${n} is ready to ship`
  if (view.status === 'Cancelled') return `${n} was cancelled`
  if (view.status === 'Closed') return `${n} is closed`
  return `${n}: ${view.status}`
}

// One status email. `first` is the sign-up confirmation.
function statusEmail({ view, token, unsubscribeToken, customerCode, first = false, fromRequest = false }) {
  const link = caseLink(token)
  const shownCode = formatTrackingCode(token)
  const est = longDate(view.estCompletionDate)
  const shipped = view.history.find((h) => h.stage === 'Shipped')
  const lead = first
    ? `You'll get an email when case ${esc(view.caseNumber)} moves to its next step. Here's where it is now.`
    : `There's an update on case ${esc(view.caseNumber)}.`
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f4f8fa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;color:#0f2b3a">
  <div style="max-width:520px;margin:32px auto;background:#fff;border-radius:12px;overflow:hidden;border:1px solid #e3edf1">
    <div style="background:#207290;padding:18px 28px"><span style="color:#fff;font-weight:700;font-size:15px">${esc(labName(customerCode))}</span></div>
    <div style="padding:28px">
      <p style="margin:0 0 18px;font-size:14px;line-height:1.5">${lead}</p>
      <p style="margin:0;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#5b7383">Case ${esc(view.caseNumber)}${view.patientInitials ? ` &middot; patient ${esc(view.patientInitials)}` : ''}</p>
      <p style="margin:6px 0 0;font-size:24px;font-weight:700;color:#207290">${esc(view.onHold ? 'On hold' : view.status)}</p>
      ${shipped && view.status === 'Shipped' ? `<p style="margin:6px 0 0;font-size:14px;color:#3d5564">Shipped ${esc(longDate(shipped.changedAt))}</p>` : ''}
      ${est ? `<p style="margin:6px 0 0;font-size:14px;color:#3d5564">${esc(view.estimateLabel)}: ${esc(est)}</p>` : ''}
      ${view.notice ? `<p style="margin:16px 0 0;padding:12px 14px;background:#fff7e6;border-radius:8px;font-size:14px;line-height:1.5">${esc(view.notice)}</p>` : ''}
      ${shownCode ? `<p style="margin:16px 0 0;font-size:14px;color:#3d5564">Tracking code: <strong style="font-family:Menlo,Consolas,monospace;color:#0f2b3a">${esc(shownCode)}</strong></p>` : ''}
      <p style="margin:24px 0 0"><a href="${esc(link)}" style="display:inline-block;background:#06babe;color:#fff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 22px;border-radius:8px">See the case</a></p>
    </div>
    <div style="padding:16px 28px;border-top:1px solid #e3edf1;font-size:12px;line-height:1.5;color:#5b7383">
      ${fromRequest ? 'You sent us this case through our website.' : 'You asked for updates on this case at aimdentallab.com.'} <a href="${esc(unsubscribeLink(token, unsubscribeToken))}" style="color:#207290">Stop emails for this case</a>.
    </div>
  </div></body></html>`
  return { subject: first ? `Updates on case ${view.caseNumber}` : subjectFor(view), html }
}

// The case's tracking code (private link + typed code), made on first use.
// A clash with another case's code is astronomically rare; try again if so.
async function ensureCaseTrackingCode(caseRow, query = (s, p) => db.query(s, p)) {
  if (caseRow.tracking_token) return caseRow.tracking_token
  for (let attempt = 0; ; attempt++) {
    try {
      const { rows } = await query(
        'UPDATE cases SET tracking_token = COALESCE(tracking_token, $1) WHERE id = $2 RETURNING tracking_token',
        [newTrackingToken(), caseRow.id]
      )
      caseRow.tracking_token = rows[0].tracking_token
      return caseRow.tracking_token
    } catch (err) {
      if (err.code !== '23505' || attempt >= 2) throw err
    }
  }
}

const CASE_FIELDS = `c.id, c.evident_case_number, c.evident_customer_code, c.patient, c.status, c.evident_status,
  c.booked_on, c.arrived_on, c.ship_date, c.evident_synced_at, c.updated_at, c.tracking_token`

// Adds (or re-activates) an email for a case and sends the confirmation.
// Returns 'subscribed' or 'already'.
async function subscribe({ caseRow, view, email, send, query = (s, p) => db.query(s, p) }) {
  const e = String(email).trim().toLowerCase()
  const unsub = crypto.randomBytes(16).toString('base64url')
  const { rows } = await query(
    `INSERT INTO case_status_subscriptions (case_id, email, unsubscribe_token, last_state)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (case_id, email) DO UPDATE
       SET unsubscribed_at = NULL, last_state = EXCLUDED.last_state
       WHERE case_status_subscriptions.unsubscribed_at IS NOT NULL
     RETURNING unsubscribe_token`,
    [caseRow.id, e, unsub, stateKey(view)]
  )
  if (!rows.length) return 'already'
  await send({ to: e, ...statusEmail({ view, token: caseRow.tracking_token, unsubscribeToken: rows[0].unsubscribe_token, customerCode: caseRow.evident_customer_code, first: true }) })
  return 'subscribed'
}

// One case's status emails, or (a token from a "your cases" email) the whole
// request: no more new-case emails and no status emails for its cases.
async function unsubscribe(token, query = (s, p) => db.query(s, p)) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(token)) return false
  const { rowCount } = await query(
    'UPDATE case_status_subscriptions SET unsubscribed_at = COALESCE(unsubscribed_at, NOW()) WHERE unsubscribe_token = $1',
    [token]
  )
  if (rowCount > 0) return true
  const { rows } = await query(
    'UPDATE tracking_requests SET unsubscribed_at = COALESCE(unsubscribed_at, NOW()) WHERE unsubscribe_token = $1 RETURNING id',
    [token]
  )
  if (!rows.length) return false
  await query('UPDATE case_status_subscriptions SET unsubscribed_at = COALESCE(unsubscribed_at, NOW()) WHERE request_id = $1', [rows[0].id])
  return true
}

// After a sync: one email per subscribed case whose state changed since the
// last email. Returns { checked, sent, failed }.
async function notifyCaseSubscribers({ send, today, query = (s, p) => db.query(s, p) }) {
  const { rows } = await query(
    `SELECT s.id AS sub_id, s.email, s.unsubscribe_token, s.last_state, s.request_id, ${CASE_FIELDS}
     FROM case_status_subscriptions s JOIN cases c ON c.id = s.case_id
     WHERE s.unsubscribed_at IS NULL AND c.tracking_token IS NOT NULL
       ${KH_PAUSED_SQL}
     ORDER BY s.id`
  )
  const out = { checked: rows.length, sent: 0, failed: 0 }
  for (const r of rows) {
    const view = evidentTrackingView(r, [], today)
    const key = stateKey(view)
    if (key === r.last_state || linkExpired(r, view, today)) continue
    try {
      await send({ to: r.email, ...statusEmail({ view, token: r.tracking_token, unsubscribeToken: r.unsubscribe_token, customerCode: r.evident_customer_code, fromRequest: !!r.request_id }) })
      await query('UPDATE case_status_subscriptions SET last_state = $1, last_notified_at = NOW() WHERE id = $2', [key, r.sub_id])
      out.sent++
    } catch (err) {
      out.failed++
      console.error(`[case-status-emails] email for case ${r.evident_case_number} failed:`, err.message)
    }
  }
  return out
}

module.exports = {
  enabled, statusEmail, subjectFor, subscribe, unsubscribe, notifyCaseSubscribers, caseLink, CASE_FIELDS,
  ensureCaseTrackingCode, esc, longDate,
}
