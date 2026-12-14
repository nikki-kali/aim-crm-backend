// Frederick Zareh's own report on his leads (user, 2026-12-15, built like the
// follow-up on Yoel's doctors): every Monday, Wednesday and Friday, all his
// leads and which are already sending cases. To Frederick, bcc media@.
//
// His leads are the CRM leads assigned to him, plus any doctor assigned to him
// as a client without a lead (one he brought in that went straight into
// Evident). A lead is tied to its cases by its Evident account number, or by
// the client it became, never by guessing from the doctor's name. "Sending
// cases" is a case booked this month, month to date, as in Yoel's report.
const db = require('../config/db')
const { sendEmail } = require('./email')
const { leadDisplayStatus } = require('./repLeads')
const {
  BRAND, escapeHtml, money, shortDate, longDate, monthName, section, td, doctorCell, groupDoctors, emailShell,
} = require('./yoelDoctorFollowup')

const FREDERICK = { email: 'frederick@aimdentallab.com', firstName: 'Frederick' }
const LEADS_REPORT_RECIPIENTS = { to: ['frederick@aimdentallab.com'], bcc: ['media@aimdentallab.com'] }

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim()

// The rep's leads, one row per account, with last case and month to date as of
// `asOf` (YYYY-MM-DD, included). A case with no customer code (older CRM
// cases) belongs to the client by name.
async function fetchRepLeads(email, asOf, query = (sql, params) => db.query(sql, params)) {
  const { rows } = await query(
    `WITH mine AS (
       SELECT l.doctor_name AS name, l.clinic_name AS practice, l.status, l.won_confirmed_at, l.last_contacted_at,
              COALESCE(cl.evident_customer_code, l.evident_customer_code) AS code, cl.doctor_name AS client_name,
              COALESCE(cl.evident_customer_code, l.evident_customer_code, cl.id::text, l.id::text) AS acct,
              0 AS ord, l.updated_at
       FROM leads l
       JOIN users u ON u.id = l.assigned_to AND u.email = $1
       LEFT JOIN clients cl ON cl.id = l.converted_to_client_id
       WHERE l.is_archived IS NOT TRUE
       UNION ALL
       SELECT cl.doctor_name, cl.clinic_name, NULL, NULL, NULL, cl.evident_customer_code, cl.doctor_name,
              COALESCE(cl.evident_customer_code, cl.id::text), 1, cl.updated_at
       FROM clients cl
       JOIN users u ON u.id = cl.assigned_to AND u.email = $1
     ),
     accts AS (
       SELECT DISTINCT ON (acct) * FROM mine ORDER BY acct, ord, updated_at DESC NULLS LAST
     )
     SELECT a.name, a.practice, a.code, a.status, a.won_confirmed_at,
            (a.last_contacted_at AT TIME ZONE 'America/New_York')::date::text AS last_contact,
            MAX(d.day)::text AS last_case,
            COUNT(d.day) FILTER (WHERE d.day >= date_trunc('month', $2::date)::date) AS cases_mtd,
            COALESCE(SUM(d.value) FILTER (WHERE d.day >= date_trunc('month', $2::date)::date), 0) AS value_mtd
     FROM accts a
     LEFT JOIN LATERAL (
       SELECT COALESCE(c.booked_on, c.created_at::date) AS day, c.value
       FROM cases c
       WHERE (c.evident_customer_code = a.code OR (c.evident_customer_code IS NULL AND c.client_name = a.client_name))
         AND COALESCE(c.booked_on, c.created_at::date) <= $2::date
     ) d ON true
     GROUP BY a.acct, a.name, a.practice, a.code, a.status, a.won_confirmed_at, a.last_contacted_at
     ORDER BY a.name`,
    [email, asOf],
  )
  return rows.map((r) => {
    const name = clean(r.name)
    const practice = clean(r.practice)
    return {
      name,
      practice: practice && practice.toLowerCase() !== name.toLowerCase() ? practice : null,
      code: r.code || null,
      status: r.status ? leadDisplayStatus(r) : 'Client',
      lastContact: r.last_contact ? String(r.last_contact).slice(0, 10) : null,
      lastCase: r.last_case ? String(r.last_case).slice(0, 10) : null,
      casesMtd: Number(r.cases_mtd) || 0,
      valueMtd: Number(r.value_mtd) || 0,
    }
  })
}

// How far along a lead with no case is, furthest first.
const STAGE_ORDER = ['Won – waiting for first case', 'Won', 'Client', 'Pending', 'Proposal', 'Contacted', 'Lead']
const stageRank = (s) => (STAGE_ORDER.includes(s) ? STAGE_ORDER.indexOf(s) : STAGE_ORDER.length)

// Sending cases this month, sent before but not this month, no case yet, and
// lost. A lead with cases is grouped by its cases whatever its status. Pure.
function groupLeads(leads, asOf) {
  const { active, quiet, never } = groupDoctors(leads, asOf)
  const working = never.filter((l) => l.status !== 'Lost').sort((a, b) => stageRank(a.status) - stageRank(b.status) || a.name.localeCompare(b.name))
  return { active, quiet, working, lost: never.filter((l) => l.status === 'Lost') }
}

const leadCell = (l) => doctorCell({ name: l.name, code: [l.practice, l.code].filter(Boolean).join(' · ') })

// The email for `asOf` (the last New York business day). Pure.
function buildLeadsReportEmail(firstName, leads, asOf) {
  const { active, quiet, working, lost } = groupLeads(leads, asOf)
  const total = leads.length
  const month = monthName(asOf)
  const contact = (l) => (l.lastContact ? shortDate(l.lastContact) : '—')
  const body = `
  <p style="margin:0 0 4px;font-size:22px;font-weight:700;color:${BRAND.navy}">${escapeHtml(firstName)}'s Leads</p>
  <p style="margin:0 0 16px;font-size:13px;color:${BRAND.slate}">Cases through ${escapeHtml(longDate(asOf))}</p>
  <p style="margin:0;font-size:15px;color:${BRAND.ink}"><b>${active.length} of ${total}</b> lead${total === 1 ? '' : 's'} sent a case in ${month} so far.</p>
  ${section('Active: sending cases', `At least one case booked in ${month} (month to date)`, BRAND.navy,
    [['Doctor', '52%'], ['Last case', '20%', true], [`${month} to date`, '28%', true]],
    active.map((l) => `<tr>${td(leadCell(l), '52%')}${td(shortDate(l.lastCase), '20%', true)}${td(`${l.casesMtd} case${l.casesMtd === 1 ? '' : 's'}<br>${money(l.valueMtd)}`, '28%', true)}</tr>`))}
  ${section('Sent cases before, none this month', `No case booked in ${month} yet, most recent first`, BRAND.red,
    [['Doctor', '52%'], ['Last case', '24%', true], ['Days since', '24%', true]],
    quiet.map((l) => `<tr>${td(leadCell(l), '52%')}${td(shortDate(l.lastCase), '24%', true)}${td(String(l.daysSince), '24%', true)}</tr>`))}
  ${section('No case yet', 'Leads still being worked, furthest along first', BRAND.navy,
    [['Doctor', '48%'], ['Status', '30%'], ['Last contact', '22%', true]],
    working.map((l) => `<tr>${td(leadCell(l), '48%')}${td(escapeHtml(l.status), '30%')}${td(contact(l), '22%', true)}</tr>`))}
  ${lost.length ? section('Lost', 'Marked Lost in the CRM', BRAND.slate,
    [['Doctor', '78%'], ['Last contact', '22%', true]],
    lost.map((l) => `<tr>${td(leadCell(l), '78%')}${td(contact(l), '22%', true)}</tr>`)) : ''}
  <p style="margin:26px 0 0;font-size:11px;line-height:1.5;color:${BRAND.slate}">These are the leads and doctors under ${escapeHtml(firstName)} in the CRM. Cases come from Evident through the CRM's daily sync, are matched by Evident account number and count by booking date.</p>`
  return {
    subject: `${firstName}'s Leads: Who's Sending Cases - ${longDate(asOf)}`,
    html: emailShell(body),
    counts: { total, active: active.length, quiet: quiet.length, working: working.length, lost: lost.length },
  }
}

// Builds and sends Frederick's report for `asOf`. `to` replaces the real
// recipients (the approver preview); `test` marks the subject.
async function sendFrederickLeadsReport(asOf, { to, test = false, fetch = (day) => fetchRepLeads(FREDERICK.email, day), send = sendEmail } = {}) {
  const leads = await fetch(asOf)
  if (leads.length === 0) return { sent: false, reason: 'Frederick has no leads or doctors in the CRM yet' }
  const { subject, html, counts } = buildLeadsReportEmail(FREDERICK.firstName, leads, asOf)
  await send({ ...(to ? { to } : LEADS_REPORT_RECIPIENTS), subject: `${test ? 'PREVIEW - ' : ''}${subject}`, html })
  return { sent: true, subject, counts }
}

module.exports = { LEADS_REPORT_RECIPIENTS, fetchRepLeads, groupLeads, buildLeadsReportEmail, sendFrederickLeadsReport }
