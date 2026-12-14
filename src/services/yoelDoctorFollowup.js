// Ben's follow-up on Yoel Klein's doctors (user, 2026-12-08): every Monday,
// Wednesday and Friday, which of Yoel's doctors are doing business with us
// (at least one case booked this month, month to date: Ben, 2026-12-08, not
// the last 30 days) and which are not. To Ben, cc Yoel and Elizabeth's
// office, bcc media@.
//
// Yoel's doctors are the CRM clients assigned to him: the daily Evident sync
// files a doctor under him when a new case shows him as the salesperson
// (evidentCaseSync.js), and an admin can assign more in the CRM. Cases are the
// CRM's copy of Evident's (synced every morning), dated by booking date; the
// CRM's Evident history starts 26 June 2026.
const db = require('../config/db')
const { sendEmail } = require('./email')
const { SCANNER_DOCTORS } = require('./evidentReport/scannerDoctors')

// Offices with several Evident accounts (Harbor Dental: Dr. Tran KH2291, Dr.
// Husney KH2217 and the main account KH2290), from the same list the
// leadership dashboard uses, so both reports show such an office as one row
// with the same figures (Ben, 2026-12-11: Harbor Dental differed). One entry
// per member code: [code, office key, office name].
const MULTI_ACCOUNT_OFFICES = SCANNER_DOCTORS
  .filter((d) => Array.isArray(d.codes) && d.codes.length > 1)
  .flatMap((d) => d.codes.map((code) => [code, d.code, d.name]))

const YOEL_EMAIL = 'yoel@khdentallab.com'
const HISTORY_START = '2026-06-26'
const FOLLOWUP_RECIPIENTS = {
  to: ['ben@aimdentallab.com'],
  cc: ['yoel@khdentallab.com', 'execassistant@aimdentallab.com'],
  bcc: ['media@aimdentallab.com'],
}
// Monday, Wednesday, Friday (getUTCDay of the New York date).
const SEND_WEEKDAYS = new Set([1, 3, 5])

const BRAND = { teal: '#06babe', navy: '#207290', ink: '#10353f', slate: '#5b7a86', line: '#dcebe9', red: '#c8102e' }

const escapeHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const money = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('en-US')
const shortDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
const longDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
const monthStart = (iso) => `${iso.slice(0, 7)}-01`
const monthName = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' })
const daysBetween = (fromIso, toIso) => Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86400000)

// Each of Yoel's accounts with its last case and its month to date, as of
// `asOf` (YYYY-MM-DD, included). One row per Evident customer code: the CRM
// can hold two clients for one account (KH2216 is both "JODAL DENTAL" and
// "Dr. Haddad"). A case belongs to the account by customer code; a case with
// no code (older CRM cases) by the client's name. A coded case is never
// matched by name, so another account's case with the same name (a "HARBOR
// DENTAL" case under KH2217) is not counted. An office with several Evident
// accounts (MULTI_ACCOUNT_OFFICES) is one row covering all of its accounts,
// including any not filed under Yoel, as on the leadership dashboard.
async function fetchYoelDoctorActivity(asOf, query = (sql, params) => db.query(sql, params)) {
  const { rows } = await query(
    `WITH office AS (
       SELECT o.code, o.office, o.office_name, o.ord
       FROM unnest($3::text[], $4::text[], $5::text[]) WITH ORDINALITY AS o(code, office, office_name, ord)
     ),
     mine AS (
       SELECT cl.doctor_name, cl.evident_customer_code AS code,
              COALESCE(o.office, cl.evident_customer_code, cl.id::text) AS acct,
              o.office_name
       FROM clients cl
       JOIN users u ON u.id = cl.assigned_to AND u.email = $1
       LEFT JOIN office o ON o.code = cl.evident_customer_code
     ),
     accts0 AS (
       SELECT acct, MIN(office_name) AS office_name,
              array_agg(DISTINCT code) FILTER (WHERE code IS NOT NULL) AS own_codes,
              string_agg(DISTINCT doctor_name, ' / ' ORDER BY doctor_name) AS name,
              array_agg(doctor_name) AS names
       FROM mine
       GROUP BY acct
     ),
     accts AS (
       SELECT a0.acct, COALESCE(a0.office_name, a0.name) AS name, a0.names,
              CASE WHEN a0.office_name IS NOT NULL
                   THEN ARRAY(SELECT o.code FROM office o WHERE o.office = a0.acct ORDER BY o.ord)
                   ELSE COALESCE(a0.own_codes, '{}'::text[]) END AS codes
       FROM accts0 a0
     )
     SELECT a.name, NULLIF(array_to_string(a.codes, ' / '), '') AS code,
            MAX(d.day)::text AS last_case,
            COUNT(d.day) FILTER (WHERE d.day >= date_trunc('month', $2::date)::date) AS cases_mtd,
            COALESCE(SUM(d.value) FILTER (WHERE d.day >= date_trunc('month', $2::date)::date), 0) AS value_mtd
     FROM accts a
     LEFT JOIN LATERAL (
       SELECT COALESCE(c.booked_on, c.created_at::date) AS day, c.value
       FROM cases c
       WHERE (CASE WHEN cardinality(a.codes) > 0
                   THEN c.evident_customer_code = ANY(a.codes) OR (c.evident_customer_code IS NULL AND c.client_name = ANY(a.names))
                   ELSE c.client_name = ANY(a.names) END)
         AND COALESCE(c.booked_on, c.created_at::date) <= $2::date
     ) d ON true
     GROUP BY a.acct, a.name, a.codes
     ORDER BY a.name`,
    [YOEL_EMAIL, asOf,
      MULTI_ACCOUNT_OFFICES.map((o) => o[0]), MULTI_ACCOUNT_OFFICES.map((o) => o[1]), MULTI_ACCOUNT_OFFICES.map((o) => o[2])]
  )
  return rows.map((r) => ({
    name: String(r.name || '').replace(/\s+/g, ' ').trim(),
    code: r.code || null,
    // As text from SQL: pg turns a date into local midnight, which toISOString
    // moves to the day before on a server east of UTC.
    lastCase: r.last_case ? String(r.last_case).slice(0, 10) : null,
    casesMtd: Number(r.cases_mtd) || 0,
    valueMtd: Number(r.value_mtd) || 0,
  }))
}

// Splits the doctors into doing business (a case booked this month, up to
// `asOf`), not sending (last case before this month) and no case yet. Pure.
function groupDoctors(doctors, asOf) {
  const active = []
  const quiet = []
  const never = []
  for (const d of doctors) {
    if (!d.lastCase) never.push(d)
    else if (d.lastCase >= monthStart(asOf)) active.push(d)
    else quiet.push({ ...d, daysSince: daysBetween(d.lastCase, asOf) })
  }
  active.sort((a, b) => b.valueMtd - a.valueMtd || a.name.localeCompare(b.name))
  quiet.sort((a, b) => a.daysSince - b.daysSince || a.name.localeCompare(b.name))
  never.sort((a, b) => a.name.localeCompare(b.name))
  return { active, quiet, never }
}

// The white card every follow-up email sits in (shared with repLeadsReport.js).
const emailShell = (body) => `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f8f8;font-family:-apple-system,'Segoe UI',Arial,sans-serif">
<div style="max-width:600px;margin:24px auto;background:#ffffff;border:1px solid ${BRAND.line};border-radius:16px;padding:26px 24px;border-top:4px solid ${BRAND.teal}">${body}</div>
</body></html>`

function section(title, sub, color, head, rows) {
  const th = (t, w, right) => `<td width="${w}" style="padding:0 0 6px;font-size:10px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:${BRAND.slate}${right ? ';text-align:right' : ''}">${t}</td>`
  return `
  <div style="margin:22px 0 0">
    <p style="margin:0 0 2px;font-size:15px;font-weight:700;color:${color}">${title}</p>
    <p style="margin:0 0 10px;font-size:12px;color:${BRAND.slate}">${sub}</p>
    ${rows.length === 0 ? `<p style="margin:0;font-size:13px;color:${BRAND.slate}">None.</p>` : `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;table-layout:fixed">
      <tr>${head.map(([t, w, right]) => th(t, w, right)).join('')}</tr>
      ${rows.join('')}
    </table>`}
  </div>`
}

const td = (html, w, right) => `<td width="${w}" style="padding:7px 0;border-top:1px solid ${BRAND.line};font-size:13px;line-height:1.35;color:${BRAND.ink};${right ? 'text-align:right;white-space:nowrap;' : 'word-break:break-word;'}">${html}</td>`
const doctorCell = (d) => `${escapeHtml(d.name)}${d.code ? `<br><span style="font-size:11px;color:${BRAND.slate}">${escapeHtml(d.code)}</span>` : ''}`

// The email for `asOf` (the last New York business day). Pure.
function buildYoelFollowupEmail(doctors, asOf) {
  const { active, quiet, never } = groupDoctors(doctors, asOf)
  const total = doctors.length
  const month = monthName(asOf)
  const subject = `Yoel's Doctors: Who's Sending Cases - ${longDate(asOf)}`
  const body = `
  <p style="margin:0 0 4px;font-size:22px;font-weight:700;color:${BRAND.navy}">Yoel's Doctors</p>
  <p style="margin:0 0 16px;font-size:13px;color:${BRAND.slate}">Cases through ${escapeHtml(longDate(asOf))}</p>
  <p style="margin:0;font-size:15px;color:${BRAND.ink}"><b>${active.length} of ${total}</b> doctor${total === 1 ? '' : 's'} sent a case in ${month} so far. <b>${quiet.length + never.length}</b> did not.</p>
  ${section('Doing business with us', `At least one case booked in ${month} (month to date)`, BRAND.navy,
    [['Doctor', '52%'], ['Last case', '20%', true], [`${month} to date`, '28%', true]],
    active.map((d) => `<tr>${td(doctorCell(d), '52%')}${td(shortDate(d.lastCase), '20%', true)}${td(`${d.casesMtd} case${d.casesMtd === 1 ? '' : 's'}<br>${money(d.valueMtd)}`, '28%', true)}</tr>`))}
  ${section('Not sending cases', `No case booked in ${month} yet, most recent first`, BRAND.red,
    [['Doctor', '52%'], ['Last case', '24%', true], ['Days since', '24%', true]],
    quiet.map((d) => `<tr>${td(doctorCell(d), '52%')}${td(shortDate(d.lastCase), '24%', true)}${td(String(d.daysSince), '24%', true)}</tr>`))}
  ${section('No case yet', `No case since ${shortDate(HISTORY_START)}, 2026, when the CRM's Evident history starts`, BRAND.red,
    [['Doctor', '100%']],
    never.map((d) => `<tr>${td(doctorCell(d), '100%')}</tr>`))}
  <p style="margin:26px 0 0;font-size:11px;line-height:1.5;color:${BRAND.slate}">Yoel's doctors are the ones with Yoel as the sales rep in the CRM, which follows Evident's Salesperson. Cases come from Evident through the CRM's daily sync and count by booking date. An office with several Evident accounts (Harbor Dental) is one row with all its accounts, as on the leadership dashboard.</p>`
  return { subject, html: emailShell(body), counts: { total, active: active.length, quiet: quiet.length, never: never.length } }
}

// Builds and sends the follow-up for `asOf`. `to`/`cc`/`bcc` override the
// recipients (the approver preview); `test` marks the subject.
async function sendYoelFollowup(asOf, { to, cc, bcc, test = false, fetch = fetchYoelDoctorActivity, send = sendEmail } = {}) {
  const doctors = await fetch(asOf)
  if (doctors.length === 0) return { sent: false, reason: 'Yoel has no doctors in the CRM yet' }
  const { subject, html, counts } = buildYoelFollowupEmail(doctors, asOf)
  const recipients = to ? { to, cc, bcc } : FOLLOWUP_RECIPIENTS
  await send({
    to: recipients.to,
    ...(recipients.cc && recipients.cc.length ? { cc: recipients.cc } : {}),
    ...(recipients.bcc && recipients.bcc.length ? { bcc: recipients.bcc } : {}),
    subject: `${test ? 'PREVIEW - ' : ''}${subject}`,
    html,
  })
  return { sent: true, subject, counts }
}

module.exports = {
  YOEL_EMAIL, FOLLOWUP_RECIPIENTS, SEND_WEEKDAYS, fetchYoelDoctorActivity, groupDoctors, buildYoelFollowupEmail, sendYoelFollowup,
  // Shared with Frederick's leads report (repLeadsReport.js).
  BRAND, escapeHtml, money, shortDate, longDate, monthName, section, td, doctorCell, emailShell,
}
