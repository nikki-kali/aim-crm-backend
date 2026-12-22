// Lead rules for the sales rep app (docs/superpowers/specs/2026-12-12-sales-rep-app-design.md).
//
// A rep can mark a lead Won, but it shows "Won – waiting for first case"
// until Evident's reports show a case booked under the lead's account number
// (won_confirmed_at, set by confirmWonLeads during the Evident sync).
const { sendEmail } = require('./email')
const { normalizeDoctorName } = require('./evidentCrmSync')

const REP_LEAD_STATUSES = ['Lead', 'Contacted', 'Proposal', 'Pending', 'Won', 'Lost']
const OFFICE_EMAIL = 'media@aimdentallab.com'
const WAITING_LABEL = 'Won – waiting for first case'

function leadDisplayStatus(lead) {
  if (lead.status === 'Won' && !lead.won_confirmed_at) return WAITING_LABEL
  return lead.status
}

// Old leads get a number the first time they move past "Lead"; leads still
// at "Lead" never use one up, and neither do lost ones (no Evident account
// for a doctor who said no).
function needsAccountNumber(nextStatus, code) {
  return nextStatus !== 'Lead' && nextStatus !== 'Lost' && !code
}

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

// The lead's owner: repName is "Usher for Yoel" when someone works from
// another rep's leads, and the account belongs to Yoel.
const salespersonOf = (repName) => String(repName).split(' for ').pop()

function newLeadEmail({ lead, repName }) {
  const code = lead.evident_customer_code
  const salesperson = salespersonOf(repName)
  const subject = code
    ? `Please set up in Evident: ${code} ${lead.doctor_name} (${salesperson})`
    : `New lead, no account number yet: ${lead.doctor_name} (${repName})`
  const heading = code ? 'Please set up this new doctor in Evident' : 'New lead, no account number yet'
  const intro = code
    ? 'Elizabeth, a sales rep added this doctor to the CRM. Please set them up as a new customer in Evident:'
    : `${repName} has no account number series for ${lead.brand} yet. Add one on the CRM's Users page. The lead gets its number the next time its status changes to Contacted or later, and another email comes here then.`
  // The CRM finds the doctor's cases by this number and gives the doctor to
  // Evident's salesperson, so both have to be entered as shown.
  const steps = code ? [
    `Account number: <b>${esc(code)}</b>, exactly as written`,
    `Salesperson: <b>${esc(salesperson)}</b>`,
    'Doctor, practice and contact details: from the table below',
  ] : []
  const stepsHtml = steps.length ? `
  <ol style="margin:0 0 12px;padding-left:20px;font-size:14px;line-height:1.6">
    ${steps.map((s) => `<li>${s}</li>`).join('\n    ')}
  </ol>
  <p style="margin:0 0 16px;font-size:13px;color:#64748b">The CRM finds this doctor's cases by the account number and credits them to the salesperson, so both need to match.</p>` : ''
  const rows = [
    ['Account number', code || 'Not set yet'],
    ['Sales rep', repName],
    ['Brand', lead.brand],
    ['Doctor', lead.doctor_name],
    ['Practice', lead.clinic_name],
    ['Phone', lead.phone],
    ['Email', lead.email],
    ['Address', lead.address],
    ['Notes', lead.notes],
  ]
  const html = `<div style="font-family:Arial,sans-serif;color:#1f2937;max-width:560px">
  <h2 style="margin:0 0 4px;color:#207290;font-size:18px">${esc(heading)}</h2>
  <p style="margin:0 0 ${code ? '8px;font-size:14px;color:#1f2937' : '16px;font-size:13px;color:#64748b'}">${esc(intro)}</p>${stepsHtml}
  <table style="border-collapse:collapse;width:100%;font-size:14px">
    ${rows.map(([k, v]) => `<tr><td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;color:#64748b;width:140px;vertical-align:top">${esc(k)}</td><td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;white-space:pre-wrap">${esc(v) || '—'}</td></tr>`).join('\n    ')}
  </table>
</div>`
  return { subject, html }
}

// Elizabeth sets new doctors up in Evident, so the "please set up" email is
// addressed to her, with the office and Ben copied (user's request, 2026-12-23).
const EVIDENT_SETUP_TO = 'execassistant@aimdentallab.com'
const EVIDENT_SETUP_CC = [OFFICE_EMAIL, 'ben@aimdentallab.com']

// Tells about a new lead: when its number is assigned, asks Elizabeth to set
// it up in Evident; when the rep has no series for that brand, tells the
// office only. Never fails the request that triggered it.
async function notifyOffice(lead, repName) {
  try {
    const { subject, html } = newLeadEmail({ lead, repName })
    if (lead.evident_customer_code) {
      await sendEmail({ to: EVIDENT_SETUP_TO, cc: EVIDENT_SETUP_CC, subject, html })
    } else {
      await sendEmail({ to: OFFICE_EMAIL, subject, html })
    }
  } catch (err) {
    console.error('rep app: new-lead email to the office failed', err)
  }
}

// Same comparison the sync uses, also ignoring a leading "Dr".
const nameKey = (name) => normalizeDoctorName(name).replace(/^dr /, '')

// Run by the Evident sync (applyEvidentPlan) inside its transaction, with the
// customer codes of the cases it just saved. A lead whose account number
// shows up is now a doctor: it's linked to the CRM doctor holding that code
// (the sync has just created it if it was new) and becomes Won for real.
// When no single doctor can be picked — none holds the code, or several do
// and none matches the lead's doctor or practice name — the lead is left
// waiting and the code is reported, never guessed.
async function confirmWonLeads(q, codes) {
  const out = { confirmed: [], unmatched: [] }
  const wanted = [...new Set((codes || []).filter(Boolean))]
  if (!wanted.length) return out
  // Lazy: evidentCaseSync requires this module.
  const { isPlaceholderCustomer } = require('./evidentCaseSync')

  const { rows: leads } = await q.query(
    `SELECT id, doctor_name, clinic_name, evident_customer_code, status, converted_to_client_id,
            assigned_to, phone, email, address
       FROM leads WHERE evident_customer_code = ANY($1::text[])`,
    [wanted],
  )
  for (const lead of leads) {
    if (lead.converted_to_client_id) continue
    const code = lead.evident_customer_code
    const { rows } = await q.query(
      'SELECT id, doctor_name FROM clients WHERE evident_customer_code = $1',
      [code],
    )
    const holders = rows.filter((c) => !isPlaceholderCustomer(c.doctor_name))
    const names = [lead.doctor_name, lead.clinic_name].filter(Boolean).map(nameKey)
    const doctor = holders.length === 1 ? holders[0] : holders.find((c) => names.includes(nameKey(c.doctor_name)))
    if (!doctor) { out.unmatched.push(code); continue }

    await q.query(
      `UPDATE leads SET status = 'Won', won_confirmed_at = NOW(), won_marked_at = COALESCE(won_marked_at, NOW()),
         converted_to_client_id = $2, updated_at = NOW()
       WHERE id = $1`,
      [lead.id, doctor.id],
    )
    await q.query(
      `UPDATE clients SET assigned_to = COALESCE(assigned_to, $2), original_lead_id = COALESCE(original_lead_id, $3),
         phone = COALESCE(NULLIF(phone, ''), NULLIF($4, '')), email = COALESCE(NULLIF(email, ''), NULLIF($5, '')),
         address = COALESCE(NULLIF(address, ''), NULLIF($6, '')), updated_at = NOW()
       WHERE id = $1`,
      [doctor.id, lead.assigned_to, lead.id, lead.phone || '', lead.email || '', lead.address || ''],
    )
    await q.query(
      `INSERT INTO activities (entity_type, entity_id, type, description, created_by) VALUES
       ('lead', $1, 'converted', $3, NULL),
       ('client', $2, 'converted', $3, NULL)`,
      [lead.id, doctor.id, `First case booked in Evident under ${code}: now a doctor`],
    )
    out.confirmed.push({ leadId: lead.id, clientId: doctor.id, code, doctorName: lead.doctor_name })
  }
  return out
}

module.exports = {
  REP_LEAD_STATUSES,
  confirmWonLeads,
  OFFICE_EMAIL,
  leadDisplayStatus,
  needsAccountNumber,
  newLeadEmail,
  notifyOffice,
}
