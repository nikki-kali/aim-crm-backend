// Case tracking for doctors who send a case through the website (Schedule
// Pickup or Submit a Scanned Case). The request itself gets no tracking link:
// nobody knows yet how many cases it holds or what Evident will number them.
// Instead, the morning after each case is entered in Evident, the daily sync
// (jobs/evidentCrmSync.js) emails the person who made the request every new
// case of their practice booked from the request day to 7 days after: case
// number, patient initials, step, estimated date, private link and tracking
// code. From then on that address gets the normal status emails
// (caseStatusEmails.js) for those cases.
//
// The practice is found from the request's email in Evident's customer list
// (evident_customers) and in clients. Only the email: the forms prove the
// sender controls it (verify-email code), but nothing proves the phone, and a
// practice's phone is public, so a phone match would let anyone receive that
// practice's cases. Everything here is off
// unless CASE_STATUS_EMAILS_ENABLED is 'true'.
const crypto = require('crypto')
const db = require('../config/db')
const { evidentTrackingView, stateKey, formatTrackingCode } = require('./caseTracking')
const { CASE_FIELDS, caseLink, ensureCaseTrackingCode, enabled, esc, longDate } = require('./caseStatusEmails')
const { pickupBrand } = require('./email')
const { SITES, siteForBrand, urlLabel, khTrackingOn } = require('./trackSites')

const WINDOW_DAYS = 7
// Cases booked on the last day of the window reach the CRM a day or more
// later (weekends), so a request is still checked for a few days after.
const GRACE_DAYS = 5

const randomToken = () => crypto.randomBytes(16).toString('base64url')

function addDays(day, n) {
  const d = new Date(`${day}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

const isDay = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)

// Called when a pickup or scan is submitted. A pickup scheduled for later
// counts from its pickup date.
async function createTrackingRequest({ leadId, kind, brand, email, phone, pickupDate, today, query = (s, p) => db.query(s, p) }) {
  if (!email) return null
  const start = today
  const from = isDay(pickupDate) && pickupDate > start ? pickupDate : start
  const { rows } = await query(
    `INSERT INTO tracking_requests (lead_id, kind, brand, email, phone, starts_on, ends_on, unsubscribe_token)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (lead_id) DO NOTHING
     RETURNING id`,
    [leadId, kind, brand || 'Aim Dental', String(email).trim().toLowerCase(), phone || null, start, addDays(from, WINDOW_DAYS), randomToken()]
  )
  return rows[0] ? rows[0].id : null
}

// Whether a website request of this brand starts case tracking: KH only once
// its own page is live (KH_TRACKING_ENABLED).
const trackingAllowedFor = (brand) => siteForBrand(brand) !== 'KH' || khTrackingOn()

// The paragraph added to the "We've received your request" emails, naming
// the tracking page of the request's brand (never the Aim site for KH).
const trackingNote = (brand) => {
  const site = siteForBrand(brand)
  return `
    <p style="color:#374151;font-size:14px;line-height:1.6;margin:16px 0 0">
      Once each case is logged in at the lab, we'll email you its case number, a private tracking link
      and a tracking code you can enter at <a href="${SITES[site].url}" style="color:${SITES[site].header}">${urlLabel(site)}</a>.
    </p>`
}
const TRACKING_NOTE = trackingNote('Aim Dental')

// Practices (Evident customer codes) whose email on file is the request's.
const practiceCodesFor = (emailExpr) => `
  SELECT ec.code FROM evident_customers ec
   WHERE ${emailExpr} = ANY (SELECT lower(trim(x)) FROM unnest(ec.emails) x)
  UNION
  SELECT cl.evident_customer_code FROM clients cl
   WHERE cl.evident_customer_code IS NOT NULL AND lower(trim(cl.email)) = ${emailExpr}`
const PRACTICE_CODES = practiceCodesFor('r.email')

// Whether an email belongs to a practice we can track for, so the "received"
// email only promises tracking when it will happen.
async function emailOnFile(email, query = (s, p) => db.query(s, p)) {
  if (!email) return false
  const { rows } = await query(`SELECT 1 FROM (${practiceCodesFor('$1')}) p LIMIT 1`, [String(email).trim().toLowerCase()])
  return rows.length > 0
}

// Every case not yet sent to the request's address.
async function findNewCases(today, query) {
  const { rows } = await query(
    `SELECT r.id AS request_id, r.email, r.brand, r.unsubscribe_token AS request_unsubscribe, ${CASE_FIELDS}
       FROM tracking_requests r
       JOIN cases c ON c.case_number LIKE 'EVD-%'
                   AND c.evident_customer_code IN (${PRACTICE_CODES})
                   AND c.booked_on BETWEEN r.starts_on AND r.ends_on
                   AND coalesce(c.evident_status, '') <> 'Cancelled'
      WHERE r.unsubscribed_at IS NULL
        -- Only the request's own brand: a KH request gets KH cases (tracked on
        -- the KH page), an Aim request Aim cases (user, 2026-12-22).
        AND (c.evident_customer_code ILIKE 'KH%') = (r.brand = 'Kings Highway')
        ${khTrackingOn() ? '' : "AND r.brand <> 'Kings Highway' -- KH page not live yet (KH_TRACKING_ENABLED)"}
        AND $1::date <= r.ends_on + ${GRACE_DAYS}
        AND NOT EXISTS (
              SELECT 1 FROM tracking_request_cases t JOIN tracking_requests r2 ON r2.id = t.request_id
               WHERE t.case_id = c.id AND r2.email = r.email)
      ORDER BY r.id, c.evident_case_number::int`,
    [today]
  )
  return rows
}

// The email listing a request's new cases.
function newCasesEmail({ brand, cases, unsubscribeUrl }) {
  const b = pickupBrand(brand)
  const siteKey = siteForBrand(brand)
  const site = SITES[siteKey]
  // Links go to the request brand's page; the cases are that brand's (findNewCases).
  const code = siteKey === 'KH' ? 'KH' : ''
  const one = cases.length === 1
  const blocks = cases.map(({ view, code: trackCode }) => {
    const est = longDate(view.estCompletionDate)
    const shown = formatTrackingCode(trackCode)
    return `
      <div style="margin:0 0 16px;padding:16px 18px;border:1px solid #e3edf1;border-radius:10px">
        <p style="margin:0;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#5b7383">Case ${esc(view.caseNumber)}${view.patientInitials ? ` &middot; patient ${esc(view.patientInitials)}` : ''}</p>
        <p style="margin:6px 0 0;font-size:20px;font-weight:700;color:${site.header}">${esc(view.onHold ? 'On hold' : view.status)}</p>
        ${est ? `<p style="margin:4px 0 0;font-size:14px;color:#3d5564">${esc(view.estimateLabel)}: ${esc(est)}</p>` : ''}
        ${view.notice ? `<p style="margin:10px 0 0;padding:10px 12px;background:#fff7e6;border-radius:8px;font-size:13px;line-height:1.5">${esc(view.notice)}</p>` : ''}
        ${shown ? `<p style="margin:10px 0 0;font-size:14px;color:#3d5564">Tracking code: <strong style="font-family:Menlo,Consolas,monospace;color:#0f2b3a">${esc(shown)}</strong></p>` : ''}
        <p style="margin:12px 0 0"><a href="${esc(caseLink(trackCode, code))}" style="display:inline-block;background:${site.button};color:#fff;text-decoration:none;font-weight:600;font-size:14px;padding:10px 18px;border-radius:8px">Track case ${esc(view.caseNumber)}</a></p>
      </div>`
  }).join('')
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f4f8fa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;color:#0f2b3a">
  <div style="max-width:560px;margin:32px auto;background:#fff;border-radius:12px;overflow:hidden;border:1px solid #e3edf1">
    <div style="background:${site.header};padding:18px 28px"><span style="color:#fff;font-weight:700;font-size:15px">${esc(b.name)}</span></div>
    <div style="padding:28px">
      <p style="margin:0 0 18px;font-size:14px;line-height:1.5">${one ? 'Your case is logged in at the lab. Here is where it stands and how to follow it.' : `${cases.length} of your cases are logged in at the lab. Here is where each one stands and how to follow it.`}</p>
      ${blocks}
      <p style="margin:8px 0 0;font-size:13px;line-height:1.5;color:#3d5564">You can also enter the tracking code at <a href="${esc(site.url)}" style="color:${site.header}">${esc(urlLabel(siteKey))}</a>. We'll email you when ${one ? 'it moves' : 'each case moves'} to the next step. Questions? Call us at ${esc(b.phone)}.</p>
    </div>
    <div style="padding:16px 28px;border-top:1px solid #e3edf1;font-size:12px;line-height:1.5;color:#5b7383">
      You're getting this because you sent us a case through our website. <a href="${esc(unsubscribeUrl)}" style="color:${site.header}">Stop these emails</a>.
    </div>
  </div></body></html>`
  const subject = one ? `Case ${cases[0].view.caseNumber}: your tracking link and code` : `Your ${cases.length} cases: tracking links and codes`
  return { subject, html }
}

// After a real daily sync: one email per request with new cases, then the
// address is signed up for those cases' status emails. A failed email is
// tried again the next day. Returns { requests, cases, sent, failed }.
async function notifyNewCasesForRequests({ send, today, query = (s, p) => db.query(s, p) }) {
  const rows = await findNewCases(today, query)
  const groups = new Map()
  const seen = new Set() // two requests from one address in the same week: each case once
  for (const r of rows) {
    const key = `${r.email}|${r.id}`
    if (seen.has(key)) continue
    seen.add(key)
    if (!groups.has(r.request_id)) groups.set(r.request_id, [])
    groups.get(r.request_id).push(r)
  }
  const out = { requests: groups.size, cases: seen.size, sent: 0, failed: 0 }
  for (const [requestId, list] of groups) {
    const first = list[0]
    try {
      const cases = []
      for (const row of list) {
        const code = await ensureCaseTrackingCode(row, query)
        cases.push({ row, code, view: evidentTrackingView(row, [], today) })
      }
      const unsubscribeUrl = `${caseLink(cases[0].code, first.evident_customer_code)}&u=${encodeURIComponent(first.request_unsubscribe)}`
      await send({ to: first.email, ...newCasesEmail({ brand: first.brand, cases, unsubscribeUrl }) })
      for (const { row, view } of cases) {
        await query('INSERT INTO tracking_request_cases (request_id, case_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [requestId, row.id])
        // An address that stopped this case's emails before stays stopped.
        await query(
          `INSERT INTO case_status_subscriptions (case_id, email, unsubscribe_token, last_state, request_id)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT (case_id, email) DO NOTHING`,
          [row.id, first.email, randomToken(), stateKey(view), requestId]
        )
      }
      out.sent++
    } catch (err) {
      out.failed++
      console.error(`[case-tracking-requests] email for request ${requestId} failed:`, err.message)
    }
  }
  return out
}

module.exports = {
  WINDOW_DAYS, enabled, trackingAllowedFor, addDays, createTrackingRequest, emailOnFile, TRACKING_NOTE, trackingNote, newCasesEmail, notifyNewCasesForRequests, findNewCases,
}
