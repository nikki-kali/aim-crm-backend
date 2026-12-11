// Lead rules for the sales rep app (docs/superpowers/specs/2026-12-12-sales-rep-app-design.md).
//
// A rep can mark a lead Won, but it shows "Won – waiting for first case"
// until Evident's reports show a case booked under the lead's account number
// (won_confirmed_at, set by confirmWonLeads during the Evident sync).
const { sendEmail } = require('./email')

const REP_LEAD_STATUSES = ['Lead', 'Contacted', 'Proposal', 'Pending', 'Won', 'Lost']
const OFFICE_EMAIL = 'media@aimdentallab.com'
const WAITING_LABEL = 'Won – waiting for first case'

function leadDisplayStatus(lead) {
  if (lead.status === 'Won' && !lead.won_confirmed_at) return WAITING_LABEL
  return lead.status
}

// Old leads get a number the first time they move past "Lead"; leads still
// at "Lead" never use one up.
function needsAccountNumber(nextStatus, code) {
  return nextStatus !== 'Lead' && !code
}

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function newLeadEmail({ lead, repName }) {
  const subject = `New lead for Evident: ${lead.evident_customer_code} ${lead.doctor_name} (${repName})`
  const rows = [
    ['Account number', lead.evident_customer_code],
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
  <h2 style="margin:0 0 4px;color:#207290;font-size:18px">New lead for Evident</h2>
  <p style="margin:0 0 16px;font-size:13px;color:#64748b">Please create this account in Evident with the account number below.</p>
  <table style="border-collapse:collapse;width:100%;font-size:14px">
    ${rows.map(([k, v]) => `<tr><td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;color:#64748b;width:140px;vertical-align:top">${esc(k)}</td><td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;white-space:pre-wrap">${esc(v) || '—'}</td></tr>`).join('\n    ')}
  </table>
</div>`
  return { subject, html }
}

// One email per number assigned, to the office only. Never fails the
// request that triggered it.
async function notifyNumberAssigned(lead, repName) {
  try {
    const { subject, html } = newLeadEmail({ lead, repName })
    await sendEmail({ to: OFFICE_EMAIL, subject, html })
  } catch (err) {
    console.error('rep app: new-lead email to the office failed', err)
  }
}

module.exports = {
  REP_LEAD_STATUSES,
  OFFICE_EMAIL,
  leadDisplayStatus,
  needsAccountNumber,
  newLeadEmail,
  notifyNumberAssigned,
}
