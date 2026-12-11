// Daily Case Status Report (user, 2026-12-11), built from the CRM's copy of
// Evident's cases instead of EviSmart's screens. It replaces a scheduled Claude
// task that needed a browser and had not read any case data since late
// November.
//
// Sources, all already in the CRM:
// - cases: every Evident case with its status, ship date, customer and
//   product, updated by the morning Evident sync (evidentCaseSync.js).
// - case_status_events: each status change the sync saw, dated by Evident's
//   business day.
// - leads: website pickup requests (Case Pickup Schedules). Pickups booked
//   straight into EviSmart's driver route are not in the CRM.
//
// Sent to media@ only, after the morning sync has applied every day up to
// yesterday (jobs/evidentCrmSync.js), so it reads as "where every case stands
// this morning".
const db = require('../config/db')
const { sendEmail } = require('./email')

const REPORT_TO = ['media@aimdentallab.com']
const OPEN_FILTER = `c.evident_case_number IS NOT NULL AND c.evident_status IS NOT NULL AND c.evident_status NOT IN ('Sent','Cancelled','Closed')`
const LIST_LIMIT = 40
const TREND_DAYS = 5

const BRAND = { teal: '#06babe', navy: '#207290', ink: '#10353f', slate: '#5b7a86', line: '#dcebe9', red: '#c8102e', amber: '#b45309', soft: '#f4f8f8' }

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const longDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
const shortDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
const dayMonth = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

// The business day before `iso` (Monday -> Friday). Pure.
function previousBusinessDay(iso) {
  const d = new Date(`${iso}T00:00:00Z`)
  do d.setUTCDate(d.getUTCDate() - 1)
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6)
  return d.toISOString().slice(0, 10)
}

// Everything the report shows, as of `today` (New York date of the send).
// Dates come back as 'YYYY-MM-DD' text from SQL (pg would turn a date into
// local midnight and can shift it a day).
async function fetchCaseStatusData(today, query = (sql, params) => db.query(sql, params)) {
  const { rows: [sync] } = await query(
    `SELECT MAX(run_date)::text AS last_day FROM cron_job_runs WHERE job = 'evident-case-sync-day'`
  )
  const syncedThrough = sync && sync.last_day ? sync.last_day : null
  // Sent and changes since the last business day before today, through the
  // last synced day (Monday's report covers Friday to Sunday).
  const windowStart = previousBusinessDay(today)
  const windowEnd = syncedThrough && syncedThrough > windowStart ? syncedThrough : windowStart

  const [open, pickups, sent, changes, trend] = await Promise.all([
    query(
      `SELECT c.evident_case_number AS ref, c.client_name AS customer, c.product, c.evident_status AS status,
              c.ship_date::text AS ship_date
       FROM cases c WHERE ${OPEN_FILTER}
       ORDER BY c.ship_date NULLS LAST, c.client_name, c.evident_case_number`
    ),
    query(
      `SELECT COALESCE(NULLIF(TRIM(l.clinic_name), ''), l.doctor_name) AS practice, l.doctor_name, l.pickup_address AS address,
              l.pickup_window AS time_window, l.case_count, l.pickup_status AS status, l.brand,
              l.pickup_date::text AS pickup_date
       FROM leads l
       WHERE l.case_interest = 'Schedule Pickup'
         AND (l.pickup_date = $1::date
              OR (l.pickup_date < $1::date AND l.pickup_date >= $1::date - 14 AND COALESCE(l.pickup_status, 'requested') = 'requested'))
       ORDER BY l.pickup_date, l.pickup_window NULLS LAST, practice`,
      [today]
    ),
    query(
      `SELECT e.evident_case_number AS ref, COALESCE(c.client_name, '') AS customer, e.from_status
       FROM case_status_events e LEFT JOIN cases c ON c.id = e.case_id
       WHERE e.to_status = 'Sent' AND e.status_date BETWEEN $1::date AND $2::date
       ORDER BY customer, e.evident_case_number`,
      [windowStart, windowEnd]
    ),
    query(
      `SELECT e.from_status, e.to_status, COUNT(*)::int AS n
       FROM case_status_events e
       WHERE e.status_date BETWEEN $1::date AND $2::date
       GROUP BY 1, 2`,
      [windowStart, windowEnd]
    ),
    query(
      `SELECT e.status_date::text AS day, e.from_status, e.to_status, COUNT(*)::int AS n
       FROM case_status_events e
       WHERE e.status_date IN (
         SELECT DISTINCT status_date FROM case_status_events
         WHERE status_date <= $1::date AND EXTRACT(ISODOW FROM status_date) < 6
         ORDER BY status_date DESC LIMIT ${TREND_DAYS})
       GROUP BY 1, 2, 3`,
      [windowEnd]
    ),
  ])
  return { today, syncedThrough, windowStart, windowEnd, open: open.rows, pickups: pickups.rows, sent: sent.rows, changes: changes.rows, trend: trend.rows }
}

// Status changes in plain categories. A case new to the CRM (no from_status)
// that is already Sent counts as sent, not as new. Pure.
function summarizeChanges(rows) {
  const out = { newIn: 0, arrived: 0, complete: 0, sent: 0, onHold: 0, offHold: 0, closed: 0 }
  for (const r of rows) {
    const n = Number(r.n) || 0
    const from = r.from_status
    const to = r.to_status
    if (to === 'Sent') out.sent += n
    else if (to === 'Closed' || to === 'Cancelled') out.closed += n
    else if (to === 'Held') { out.onHold += n; if (!from) out.newIn += n }
    else if (!from) out.newIn += n
    else if (from === 'Held') out.offHold += n
    else if (to === 'Complete') out.complete += n
    else if (to === 'Arrived') out.arrived += n
  }
  return out
}

// The report's sections from the raw data. Pure.
function analyzeCaseStatus(data) {
  const { today, open } = data
  const notHeld = open.filter((c) => c.status !== 'Held')
  const byStatus = (s) => open.filter((c) => c.status === s).length
  const dueToday = notHeld.filter((c) => c.ship_date === today)
  const overdue = notHeld.filter((c) => c.ship_date && c.ship_date < today)
  const overdueWork = overdue.filter((c) => c.status !== 'Complete')
  const overdueArrived = overdueWork.filter((c) => c.status === 'Arrived')
  const overdueInput = overdueWork.filter((c) => c.status !== 'Arrived')
  const waitingToGo = overdue.filter((c) => c.status === 'Complete')
  const held = open.filter((c) => c.status === 'Held')
  const noShipDate = notHeld.filter((c) => !c.ship_date)
  const changes = summarizeChanges(data.changes)
  const sentAfterComplete = data.sent.filter((s) => s.from_status === 'Complete').length
  const trendDays = [...new Set(data.trend.map((r) => r.day))].sort().reverse()
  const trend = trendDays.map((day) => ({ day, ...summarizeChanges(data.trend.filter((r) => r.day === day)) }))
  const pickupsToday = data.pickups.filter((p) => p.pickup_date === today)
  const pickupsMissed = data.pickups.filter((p) => p.pickup_date < today)
  return {
    counts: {
      open: open.length, input: byStatus('Input') + byStatus('New'), arrived: byStatus('Arrived'),
      complete: byStatus('Complete'), held: held.length,
    },
    dueToday, overdueWork, overdueArrived, overdueInput, waitingToGo, held, noShipDate, changes, sentAfterComplete, trend, pickupsToday, pickupsMissed,
  }
}

// One row per customer: "9459, 9536 (2)". Pure.
function groupByCustomer(cases) {
  const map = new Map()
  for (const c of cases) {
    const key = c.customer || 'No customer name'
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(c.ref)
  }
  const byNumber = (x, y) => (Number(x) - Number(y)) || String(x).localeCompare(String(y))
  return [...map.entries()].map(([customer, refs]) => ({ customer, refs: refs.sort(byNumber) })).sort((a, b) => b.refs.length - a.refs.length || a.customer.localeCompare(b.customer))
}

// Shared cell styles live in one <style> block (STYLE) so a long report stays
// under Gmail's ~100 KB limit, past which it cuts the email off.
const STYLE = `td.h{padding:0 6px 6px 0;font-size:10px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:${BRAND.slate}}td.c{padding:6px 6px 6px 0;border-top:1px solid ${BRAND.line};font-size:13px;line-height:1.35;color:${BRAND.ink};vertical-align:top;word-break:break-word}td.r{text-align:right;white-space:nowrap;word-break:normal}`
const th = (t, w, right) => `<td width="${w}" class="h${right ? ' r' : ''}">${t}</td>`
const td = (html, w, right) => `<td width="${w}" class="c${right ? ' r' : ''}">${html}</td>`

function table(head, rows) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;table-layout:fixed;margin:4px 0 0">
    <tr>${head.map(([t, w, right]) => th(t, w, right)).join('')}</tr>${rows.join('')}</table>`
}

function sectionTitle(n, title, sub) {
  return `<p style="margin:26px 0 2px;font-size:16px;font-weight:700;color:${BRAND.navy}">${n}. ${title}</p>${sub ? `<p style="margin:0 0 8px;font-size:12px;line-height:1.5;color:${BRAND.slate}">${sub}</p>` : ''}`
}

function subTitle(text, color = BRAND.ink) {
  return `<p style="margin:16px 0 2px;font-size:14px;font-weight:700;color:${color}">${text}</p>`
}

const none = (text) => `<p style="margin:4px 0 0;font-size:13px;color:${BRAND.slate}">${text}</p>`
const more = (total, shown) => (total > shown ? `<p style="margin:6px 0 0;font-size:12px;color:${BRAND.slate}">and ${total - shown} more (all are in the CRM's Cases page).</p>` : '')

function caseTable(cases, { withShip = true } = {}) {
  const shown = cases.slice(0, LIST_LIMIT)
  const head = withShip
    ? [['Case', '13%'], ['Customer', '32%'], ['Product', '30%'], ['Status', '12%'], ['Ship date', '13%', true]]
    : [['Case', '14%'], ['Customer', '36%'], ['Product', '36%'], ['Status', '14%']]
  const rows = shown.map((c) => `<tr>${td(esc(c.ref), '13%')}${td(esc(c.customer), '32%')}${td(esc(c.product || ''), '30%')}${td(esc(c.status), '12%')}${withShip ? td(c.ship_date ? esc(dayMonth(c.ship_date)) : '', '13%', true) : ''}</tr>`)
  return table(head, rows) + more(cases.length, shown.length)
}

function customerTable(cases) {
  const groups = groupByCustomer(cases)
  const shown = groups.slice(0, LIST_LIMIT)
  return table([['Customer', '34%'], ['Cases', '54%'], ['Count', '12%', true]],
    shown.map((g) => `<tr>${td(esc(g.customer), '34%')}${td(esc(g.refs.join(', ')), '54%')}${td(String(g.refs.length), '12%', true)}</tr>`))
    + (groups.length > shown.length ? `<p style="margin:6px 0 0;font-size:12px;color:${BRAND.slate}">and ${groups.length - shown.length} more customers.</p>` : '')
}

function tile(label, value, sub, color = BRAND.navy) {
  return `<td width="20%" style="padding:10px 8px;background:${BRAND.soft};border:1px solid ${BRAND.line};border-radius:10px;vertical-align:top">
    <div style="font-size:10px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:${BRAND.slate}">${label}</div>
    <div style="margin-top:4px;font-size:22px;font-weight:700;color:${color}">${value}</div>
    <div style="margin-top:2px;font-size:11px;color:${BRAND.slate}">${sub}</div></td>`
}

// The email. Pure.
function buildCaseStatusReportEmail(data) {
  const a = analyzeCaseStatus(data)
  const { today, syncedThrough, windowStart, windowEnd } = data
  const windowLabel = windowStart === windowEnd ? shortDate(windowStart) : `${shortDate(windowStart)} to ${shortDate(windowEnd)}`
  const stale = !syncedThrough || syncedThrough < previousBusinessDay(today)
  const subject = `AIM Dental Lab Daily Case Status Report, ${longDate(today)}`

  const warning = stale
    ? `<p style="margin:12px 0 0;padding:10px 12px;border-radius:8px;background:#fdecee;color:${BRAND.red};font-size:13px;line-height:1.5"><b>Heads up:</b> the CRM's Evident data only runs through ${syncedThrough ? esc(longDate(syncedThrough)) : 'an unknown day'}. The morning sync has not applied ${esc(longDate(previousBusinessDay(today)))} yet, so some cases below may already have moved.</p>`
    : ''

  const tiles = `<table role="presentation" width="100%" cellpadding="0" cellspacing="6" border="0" style="margin:14px 0 0;border-collapse:separate"><tr>
    ${tile('In the lab', a.counts.open, 'open cases')}
    ${tile('Due today', a.dueToday.length, `ship ${dayMonth(today)}`)}
    ${tile('Overdue', a.overdueWork.length, 'past ship date', a.overdueWork.length ? BRAND.red : BRAND.navy)}
    ${tile('Done, not sent', a.waitingToGo.length, 'Complete, past ship date', a.waitingToGo.length ? BRAND.amber : BRAND.navy)}
    ${tile('Sent out', data.sent.length, windowLabel)}
  </tr></table>`

  // 1. Pickups
  const pickupRows = (list) => table(
    [['Practice', '30%'], ['Address', '34%'], ['Time', '14%'], ['Cases', '8%', true], ['Status', '14%', true]],
    list.map((p) => `<tr>${td(`${esc(p.practice)}${p.brand ? `<br><span style="font-size:11px;color:${BRAND.slate}">${esc(p.brand)}</span>` : ''}`, '30%')}${td(esc(p.address || ''), '34%')}${td(esc(p.time_window || ''), '14%')}${td(p.case_count == null ? '' : esc(p.case_count), '8%', true)}${td(esc(p.status || 'requested'), '14%', true)}</tr>`))
  const pickups = sectionTitle(1, 'Scheduled for Pickup Today', `Website pickup requests (Case Pickup Schedules) for ${esc(longDate(today))}. Pickups booked straight into EviSmart's driver route are not in the CRM.`)
    + (a.pickupsToday.length ? pickupRows(a.pickupsToday) : none('No website pickup requests for today.'))
    + (a.pickupsMissed.length ? subTitle(`Earlier requests still marked "requested" (${a.pickupsMissed.length})`, BRAND.amber)
      + `<p style="margin:0 0 4px;font-size:12px;color:${BRAND.slate}">Their pickup date has passed. Please check they were collected and update them on the Leads page.</p>`
      + table([['Date', '14%'], ['Practice', '34%'], ['Address', '38%'], ['Cases', '14%', true]],
        a.pickupsMissed.map((p) => `<tr>${td(esc(dayMonth(p.pickup_date)), '14%')}${td(esc(p.practice), '34%')}${td(esc(p.address || ''), '38%')}${td(p.case_count == null ? '' : esc(p.case_count), '14%', true)}</tr>`))
      : '')

  // 2. In the lab
  const statusTable = table([['Status', '70%'], ['Cases', '30%', true]], [
    ['Input (entered, not yet arrived)', a.counts.input],
    ['Arrived (in production)', a.counts.arrived],
    ['Complete (finished, not yet sent)', a.counts.complete],
    ['On hold', a.counts.held],
    ['<b>Total open</b>', `<b>${a.counts.open}</b>`],
  ].map(([k, v]) => `<tr>${td(k, '70%')}${td(String(v), '30%', true)}</tr>`))
  const lab = sectionTitle(2, 'In Progress / Still in the Laboratory', `Every case Evident lists as open, by its status in Evident this morning.`)
    + statusTable
    + subTitle(`Due to ship today, ${esc(dayMonth(today))} (${a.dueToday.length})`)
    + (a.dueToday.length ? caseTable(a.dueToday, { withShip: false }) : none('None.'))
    + subTitle(`Overdue in production: Arrived, past the ship date (${a.overdueArrived.length})`, a.overdueArrived.length ? BRAND.red : BRAND.ink)
    + (a.overdueArrived.length ? caseTable(a.overdueArrived) : none('None.'))
    + (a.overdueInput.length
      ? subTitle(`Overdue, still Input: entered but never arrived (${a.overdueInput.length})`, BRAND.amber)
        + `<p style="margin:0 0 4px;font-size:12px;color:${BRAND.slate}">Entered in Evident with a ship date that has passed, but never marked Arrived. Cases under "Evismart default customer" still need a doctor assigned.</p>`
        + customerTable(a.overdueInput)
      : '')
    + subTitle(`On hold (${a.held.length})`)
    + (a.held.length ? customerTable(a.held) : none('None.'))
    + (a.noShipDate.length ? subTitle(`No ship date in Evident (${a.noShipDate.length})`) + customerTable(a.noShipDate) : '')

  // 3. Out for delivery
  const out = sectionTitle(3, 'Sent Out and Waiting to Go Out', `Cases Evident marked Sent on ${esc(windowLabel)}. The driver's route and delivery times are not in the CRM.`)
    + subTitle(`Sent out (${data.sent.length})`)
    + (data.sent.length ? customerTable(data.sent) : none('No cases were marked Sent.'))
    + subTitle(`Complete, past the ship date, not marked Sent (${a.waitingToGo.length})`, a.waitingToGo.length ? BRAND.amber : BRAND.ink)
    + (a.waitingToGo.length
      ? `<p style="margin:0 0 4px;font-size:12px;color:${BRAND.slate}">Finished but still waiting to go out, or already delivered without the status being updated in Evident. Please check with shipping.</p>` + customerTable(a.waitingToGo)
      : none('None.'))

  // 4. Movement
  const c = a.changes
  const trendTable = table(
    [['Day', '22%'], ['New in', '13%', true], ['Arrived', '13%', true], ['Complete', '13%', true], ['Sent', '13%', true], ['On / off hold', '26%', true]],
    a.trend.map((t) => `<tr>${td(esc(shortDate(t.day)), '22%')}${td(String(t.newIn), '13%', true)}${td(String(t.arrived), '13%', true)}${td(String(t.complete), '13%', true)}${td(String(t.sent), '13%', true)}${td(`${t.onHold} / ${t.offHold}`, '26%', true)}</tr>`))
  const moving = sectionTitle(4, 'Summary and Notes', '')
    + `<p style="margin:0;font-size:13px;line-height:1.6;color:${BRAND.ink}"><b>Is work moving?</b> On ${esc(windowLabel)}: ${plural(c.newIn, 'new case')} came in, ${c.arrived} moved from Input to Arrived, ${plural(c.complete, 'case')} marked Complete, ${plural(data.sent.length, 'case')} sent out, ${c.onHold} put on hold and ${c.offHold} taken off hold.</p>`
    + (data.sent.length ? `<p style="margin:6px 0 0;font-size:13px;line-height:1.6;color:${BRAND.ink}">${data.sent.length - a.sentAfterComplete} of the ${data.sent.length} sent cases went out without being marked Complete first, so "Complete" in Evident undercounts finished work.</p>` : '')
    + subTitle(`Last ${a.trend.length} business days`)
    + (a.trend.length ? trendTable : none('No status changes recorded yet.'))
    + `<p style="margin:20px 0 0;font-size:11px;line-height:1.5;color:${BRAND.slate}">Built from the CRM's copy of Evident (the "Open Cases - AIM CRM" and "Cases Sent Today - AIM CRM" reports, synced each weekday morning), through ${syncedThrough ? esc(longDate(syncedThrough)) : 'an unknown day'}. Pickups are the website requests in Case Pickup Schedules. Nothing in Evident or EviSmart was opened or changed.</p>`

  const body = `
  <p style="margin:0 0 4px;font-size:22px;font-weight:700;color:${BRAND.navy}">Daily Case Status Report</p>
  <p style="margin:0;font-size:13px;color:${BRAND.slate}">AIM Dental Laboratory · ${esc(longDate(today))} · cases as of Evident's reports through ${syncedThrough ? esc(longDate(syncedThrough)) : 'an unknown day'}</p>
  ${warning}${tiles}${pickups}${lab}${out}${moving}`
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${STYLE}</style></head>
<body style="margin:0;padding:0;background:${BRAND.soft};font-family:-apple-system,'Segoe UI',Arial,sans-serif">
<div style="max-width:680px;margin:24px auto;background:#ffffff;border:1px solid ${BRAND.line};border-radius:16px;padding:26px 22px;border-top:4px solid ${BRAND.teal}">${body}</div>
</body></html>`
  return { subject, html, summary: { open: a.counts.open, dueToday: a.dueToday.length, overdue: a.overdueWork.length, waitingToGo: a.waitingToGo.length, held: a.held.length, sent: data.sent.length, pickupsToday: a.pickupsToday.length, syncedThrough, stale } }
}

// Builds and sends the report for `today`. `to` overrides the recipients (a
// preview); `test` marks the subject.
async function sendCaseStatusReport(today, { to, test = false, fetch = fetchCaseStatusData, send = sendEmail } = {}) {
  const data = await fetch(today)
  const { subject, html, summary } = buildCaseStatusReportEmail(data)
  await send({ to: to || REPORT_TO, subject: `${test ? 'PREVIEW - ' : ''}${subject}`, html })
  return { sent: true, subject, summary }
}

const enabled = () => process.env.CASE_STATUS_REPORT_ENABLED !== 'false'

module.exports = { REPORT_TO, previousBusinessDay, fetchCaseStatusData, summarizeChanges, analyzeCaseStatus, groupByCustomer, buildCaseStatusReportEmail, sendCaseStatusReport, enabled }
