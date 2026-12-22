const express = require('express')
const crypto = require('node:crypto')
const cors = require('cors')
const db = require('../config/db')
const { scoreFromLead } = require('../services/scoring')
const { sendEmail, pickupRequestedEmail, pickupBrand } = require('../services/email')
const rateLimiter = require('../middleware/rateLimiter')
const { pickupActionToken } = require('./intake')
const { isKnownEmail, verifyToken } = require('../services/emailVerification')
const trackingRequests = require('../services/caseTrackingRequests')
const { todayEt } = require('../services/cronRuns')

const router = express.Router()
const BACKEND_URL = process.env.RENDER_EXTERNAL_URL || 'https://aim-crm-backend.onrender.com'

// Valid leads.brand values sharing this CRM — anything else falls back to
// Aim Dental, so AIM's own site (which doesn't send a `brand` field at all)
// keeps working exactly as before.
const VALID_BRANDS = ['Aim Dental', 'Kings Highway']

// This endpoint is public and unauthenticated, and every field below is
// interpolated straight into HTML emails sent to real staff/customer
// inboxes — without this, a POST body like `name: "<img src=x onerror=...>"`
// renders as-is in the notification email.
const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c])
}

// This route is called from the marketing website's browser JS, which lives
// on a different origin than FRONTEND_URL (the CRM app) — app.js's global
// CORS policy only allows the CRM's origin. Rather than loosen that policy
// for every authenticated route, scope an open CORS policy to just this one
// public, unauthenticated, rate-limited endpoint. Mounted in app.js before
// the global cors()/express.json(), so both are needed here too.
router.use(cors())
router.use(express.json({ limit: '256kb' }))

function webLeadEmail({ formType, name, practice, email, phone, caseType, message, monthlyVolume, leadId, isPickup, brand, isRecurring, recurringDays, pickupWindow }) {
  const b = pickupBrand(brand)
  const rows = [
    ['Form', formType === 'scanner-program' ? 'Scanner Placement Program' : 'Contact / Start a Case'],
    ['Name', escapeHtml(name)],
    ['Practice', escapeHtml(practice) || '—'],
    ['Email', escapeHtml(email)],
    ['Phone', escapeHtml(phone) || '—'],
    caseType && ['Reason', escapeHtml(caseType)],
    monthlyVolume && ['Est. monthly volume', escapeHtml(monthlyVolume)],
    message && ['Message', escapeHtml(message)],
  ].filter(Boolean)

  const rowsHtml = rows
    .map(
      ([label, value]) => `
      <tr>
        <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;color:#6b7280;font-weight:600;white-space:nowrap">${label}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6">${value}</td>
      </tr>`
    )
    .join('')

  // Called out as its own banner (not just another table row) so it can't
  // get missed — a recurring request needs a human to actually call the
  // delivery service and set up the standing arrangement; nothing about
  // this system does that automatically.
  const recurringBannerHtml =
    isRecurring && recurringDays?.length
      ? `
      <div style="margin:20px 32px 0;padding:12px 16px;background:#fff7ed;border:1px solid #fdba74;border-radius:8px;font-size:13px;color:#9a3412">
        <strong>Recurring pickup requested</strong> — ${recurringDays.map(escapeHtml).join(', ')}${pickupWindow ? `, ${escapeHtml(pickupWindow)}` : ''}. Call the delivery service to set up the standing schedule.
      </div>`
      : ''

  // One-click stage-2/3 links — the CRM dashboard has the same "Dispatch"/
  // "Received" buttons, but isn't in regular staff use yet, so these links
  // are the actual trigger path for now. See routes/intake.js's
  // /:id/pickup-action/:stage for what they hit.
  const actionLinksHtml = isPickup
    ? `
      <div style="margin-top:24px;padding-top:20px;border-top:1px solid #f3f4f6">
        <a href="${BACKEND_URL}/api/leads/${leadId}/pickup-action/dispatched?token=${pickupActionToken(leadId, 'dispatched')}"
           style="display:inline-block;background:${b.color};color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600;font-size:13px;margin-right:10px">
          Mark Dispatched
        </a>
        <a href="${BACKEND_URL}/api/leads/${leadId}/pickup-action/received?token=${pickupActionToken(leadId, 'received')}"
           style="display:inline-block;background:#fff;color:${b.color};border:1.5px solid ${b.color};padding:9px 18px;border-radius:8px;text-decoration:none;font-weight:600;font-size:13px">
          Mark Received
        </a>
      </div>`
    : ''

  return `
    <!DOCTYPE html>
    <html><body style="margin:0;padding:0;background:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
    <div style="max-width:600px;margin:40px auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.1)">
      <div style="background:${b.color};padding:20px 32px">
        <span style="color:#fff;font-weight:700;font-size:16px">${isPickup ? 'Case Pickup Request' : 'New website lead'}</span>
      </div>
      ${recurringBannerHtml}
      <div style="padding:32px">
        <table style="width:100%;border-collapse:collapse;font-size:14px">${rowsHtml}</table>
        ${actionLinksHtml}
      </div>
      <div style="background:#f9fafb;padding:16px 32px;font-size:12px;color:#9ca3af">
        ${b.footer}
      </div>
    </div>
    </body></html>
  `
}

// Private pull endpoint: the team-owned Sheets script authenticates server to server.
router.post('/scanner-sync', rateLimiter({ windowMs: 60000, max: 30 }), async (req, res, next) => {
  const expected = process.env.SCANNER_SYNC_SECRET || ''
  const supplied = req.get('authorization') || ''
  const wanted = 'Bearer ' + expected
  const suppliedBytes = Buffer.from(supplied), wantedBytes = Buffer.from(wanted)
  if (!expected || suppliedBytes.length !== wantedBytes.length || !crypto.timingSafeEqual(suppliedBytes, wantedBytes)) {
    return res.status(401).json({ error: 'Unauthorized' })
  }
  try {
    const after = req.body.after || '1970-01-01T00:00:00.000Z'
    const afterId = String(req.body.afterId || '')
    if (!Number.isFinite(Date.parse(after))) return res.status(400).json({ error: 'Invalid cursor' })
    const { rows } = await db.query(
      `SELECT id::text, created_at, created_at::text AS cursor, notes FROM leads WHERE created_via = 'scanner-signup'
       AND (created_at > $1::timestamptz OR (created_at = $1::timestamptz AND id::text > $2))
       ORDER BY created_at, id::text LIMIT 100`, [after, afterId])
    res.json({ rows: rows.map(r => ({ id: r.id, createdAt: r.created_at, cursor: r.cursor, data: JSON.parse(r.notes) })) })
  } catch (err) { next(err) }
})

// POST /api/web-leads — public endpoint for the marketing website's Contact
// and Scanner Program forms. No API key (it's called from browser JS, so a
// key here would just be public); relies on a honeypot field + IP rate
// limiting instead, same as most public marketing-site lead forms.
router.post(
  '/',
  rateLimiter({ windowMs: 10 * 60 * 1000, max: 8 }),
  async (req, res, next) => {
    try {
      const {
        name, practice, email, phone, caseType, message, monthlyVolume, company, topic, brand,
        pickupAddress, pickupDate, pickupWindow, caseCount, instructions, verificationToken,
        isRecurring, recurringDays, scannerSignup, city, state, scanner, contact, consent, rep, utm_source, utm_medium, utm_campaign, utm_content, utm_term,
      } = req.body

      // Honeypot: real visitors never see or fill this field. Pretend success
      // so bots don't learn their submission was rejected.
      if (company) {
        return res.json({ success: true })
      }

      if (!name?.trim()) return res.status(400).json({ error: 'name is required' })
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email || '')) {
        return res.status(400).json({ error: 'a valid email is required' })
      }

      const standaloneScanner = scannerSignup === true && topic === 'Scanner Placement Program'
      if (standaloneScanner) {
        const required = { name, practice, email, phone, state, monthlyVolume }
        if (Object.values(required).some(v => typeof v !== 'string' || !v.trim() || v.length > 250) || consent !== true) {
          return res.status(400).json({ error: 'Complete the required fields and consent checkbox.' })
        }
        if ([city, scanner, contact, message].some(v => v != null && (typeof v !== 'string' || v.length > 1000))) {
          return res.status(400).json({ error: 'Invalid application details.' })
        }
      }

      // AIM's own site never sends this field, so it defaults to Aim Dental —
      // only the Kings Highway scheduler sends brand: 'Kings Highway' explicitly.
      const leadBrand = VALID_BRANDS.includes(brand) ? brand : 'Aim Dental'

      const formType = topic === 'Scanner Placement Program' ? 'scanner-program' : 'contact'
      const caseInterest = formType === 'scanner-program' ? 'Scanner Program' : caseType || 'General Inquiry'
      // The pickup scheduler and the plain Contact form both post here as
      // formType 'contact' (no distinct topic), so the pickup scheduler's
      // fixed caseType 'Schedule Pickup' is the only signal that tells them
      // apart — used for CC routing below and for the pickup_status/stage-1
      // confirmation email.
      const isPickup = caseType === 'Schedule Pickup'

      // First-time-email gate — pickup only (not the plain Contact form or
      // Scanner Program). The frontend already ran the same check via
      // /api/verify-email/request and either skipped straight to submit (a
      // known email) or made the doctor enter an emailed code first; this
      // is the server-side enforcement so the gate can't be bypassed by
      // posting directly to this endpoint. Re-checking isKnownEmail here
      // rather than trusting a client-supplied flag for the same reason.
      if (isPickup && !(await isKnownEmail(email)) && !verifyToken(email, verificationToken)) {
        return res.status(403).json({ error: 'Please verify your email before scheduling a pickup.', requiresVerification: true })
      }
      const notesParts = []
      if (monthlyVolume) notesParts.push(`Est. monthly volume: ${monthlyVolume}`)
      if (message) notesParts.push(message)
      const repKey = String(rep || utm_source || '').toLowerCase()
      const repName = repKey === 'william' ? 'William Alexander' : repKey === 'james' ? 'James Delaney' : 'Unassigned'
      const attribution = Object.fromEntries(Object.entries({ utm_source, utm_medium, utm_campaign, utm_content, utm_term }).map(([k,v]) => [k, typeof v === 'string' ? v.slice(0,200) : '']))
      const notes = standaloneScanner ? JSON.stringify({ name, practice, email, phone, city, state, monthlyVolume, scanner, contact, message, consent: true, rep: repName, ...attribution }) : notesParts.join('\n\n')

      const leadData = {
        doctor_name: name.trim(),
        lead_source: 'Website Form Submission',
        estimated_value: 0,
        intent_level: 'Medium',
        case_interest: caseInterest,
      }
      const aiScore = scoreFromLead(leadData)

      const { rows } = await db.query(
        `INSERT INTO leads
          (doctor_name, clinic_name, brand, phone, email, lead_source, referral_source,
           case_interest, notes, status, intent_level, ai_score, created_via, created_at, updated_at, last_contacted_at, pickup_status,
           pickup_date, pickup_window, pickup_address, case_count)
         VALUES ($1,$2,$3,$4,$5,'Website Form Submission',$6,$7,$8,'Lead','Medium',$9,$15,NOW(),NOW(),NOW(),$10,$11,$12,$13,$14)
         RETURNING id`,
        [
          name.trim(),
          practice || '',
          leadBrand,
          phone || '',
          email,
          formType,
          caseInterest,
          notes,
          aiScore,
          isPickup ? 'requested' : null,
          isPickup ? (pickupDate || null) : null,
          isPickup ? (pickupWindow || '') : null,
          isPickup ? (pickupAddress || '') : null,
          isPickup ? (caseCount || null) : null,
          standaloneScanner ? 'scanner-signup' : 'web-leads-api',
        ]
      )

      // Contact, Scanner Program, and Pickup submissions go to different
      // inboxes — configurable independently since they've already diverged
      // (Contact routed to media@ "for now", Scanner Program stayed on the
      // original WEB_LEADS_EMAIL/digital@ default, Pickup routes to
      // digital@ with the widest CC list of the three). Kings Highway
      // pickups route to their own inbox/CC list, distinct from AIM's.
      // ernest@ handles shipping and case pickup, so he's copied on AIM and
      // Kings Highway Pickup Scheduler and AIM Contact form notifications
      // (added 2026-10-13).
      const isKHPickup = isPickup && leadBrand === 'Kings Highway'
      const recipient =
        formType === 'scanner-program'
          ? (standaloneScanner ? (repKey === 'james' ? 'media@aimdentallab.com' : 'williama@aimdentallab.com') : process.env.WEB_LEADS_EMAIL || 'digital@aimdentallab.com')
          : isKHPickup
            ? process.env.KH_PICKUP_FORM_EMAIL || 'media@aimdentallab.com'
            : isPickup
              ? process.env.PICKUP_FORM_EMAIL || 'digital@aimdentallab.com'
              : process.env.CONTACT_FORM_EMAIL || 'media@aimdentallab.com'

      const cc =
        formType === 'scanner-program'
          ? undefined
          : isKHPickup
            ? ['ben@khdentallab.com', 'execassistant@aimdentallab.com', 'digital@khdentallab.com', 'customer@khdentallab.com', 'shipping@khdentallab.com', 'stephenm@khdentallab.com', 'ernest@aimdentallab.com']
            : isPickup
              ? ['customer@aimdentallab.com', 'media@aimdentallab.com', 'execassistant@aimdentallab.com', 'ben@aimdentallab.com', 'shipping@khdentallab.com', 'stephenm@aimdentallab.com', 'ernest@aimdentallab.com']
              : ['customer@aimdentallab.com', 'digital@aimdentallab.com', 'ernest@aimdentallab.com']

      // Email notification is best-effort — a lead that's saved but doesn't
      // trigger an email is recoverable (it's in the CRM); failing the whole
      // request over a flaky email send would lose the submission entirely.
      try {
        await sendEmail({
          to: recipient,
          cc,
          ...(standaloneScanner ? { ...(repKey === 'james' ? {} : { bcc: ['media@aimdentallab.com'] }), replyTo: email } : {}),
          subject:
            (isPickup && isRecurring ? 'RECURRING — ' : '') +
            (formType === 'scanner-program'
              ? `Scanner Program request — ${name.trim()}`
              : isKHPickup
                ? 'New Case Pickup Request - Kings Highway Dental Laboratory'
                : `New website contact — ${name.trim()}`),
          html: webLeadEmail({
            formType, name: name.trim(), practice, email, phone, caseType, message: standaloneScanner ? `Lead ID: IOS-${rows[0].id}\nReferred by: ${repName}\nUTM source: ${attribution.utm_source || 'Direct'}\nUTM medium: ${attribution.utm_medium}\nUTM campaign: ${attribution.utm_campaign}\nLocation: ${city || ''}, ${state}\nScanner: ${scanner || 'Not specified'}\nPreferred contact: ${contact || 'Either'}\nConsent: Yes\n${message || ''}` : message, monthlyVolume,
            leadId: rows[0].id, isPickup, brand: leadBrand, isRecurring, recurringDays, pickupWindow,
          }),
        })
      } catch (emailErr) {
        console.error('web-leads: email notification failed', emailErr)
      }

      // Stage 1 of 3 — confirms receipt to the requester themselves (separate
      // from the internal notification above, and independently best-effort:
      // this failing should never affect the internal one or the saved lead).
      // Stages 2/3 (dispatched/received) fire from services/pickupStatus.js,
      // triggered either by the one-click links in the internal email above
      // or by the matching buttons in the CRM dashboard (routes/leads.js) —
      // whichever staff actually use.
      if (isPickup && email) {
        // Case tracking: the cases this pickup brings in get emailed to the
        // requester once they're in Evident (services/caseTrackingRequests.js).
        let trackingNote = ''
        // Not for Kings Highway for now: KH must never be sent to the Aim
        // tracking page, and khdentallab.com has none yet (user, 2026-12-22).
        if (trackingRequests.enabled() && trackingRequests.trackingAllowedFor(leadBrand)) {
          try {
            const made = await trackingRequests.createTrackingRequest({
              leadId: rows[0].id, kind: 'pickup', brand: leadBrand, email, phone, pickupDate, today: todayEt(),
            })
            // Only promise tracking when the email is on file for a practice.
            if (made && await trackingRequests.emailOnFile(email)) trackingNote = trackingRequests.TRACKING_NOTE
          } catch (err) {
            console.error('web-leads: tracking request failed', err)
          }
        }
        try {
          await sendEmail({
            to: email,
            subject: `${pickupBrand(leadBrand).name} — pickup request received`,
            html: pickupRequestedEmail({
              doctorName: escapeHtml(name.trim()),
              pickupAddress: escapeHtml(pickupAddress),
              pickupDate: escapeHtml(pickupDate),
              pickupWindow: escapeHtml(pickupWindow),
              caseCount: escapeHtml(caseCount),
              instructions: escapeHtml(instructions),
              brand: leadBrand,
              trackingNote,
            }),
          })
        } catch (emailErr) {
          console.error('web-leads: requester confirmation email failed', emailErr)
        }
      }

      res.json({ success: true, id: rows[0].id })
    } catch (err) {
      next(err)
    }
  }
)

module.exports = router
