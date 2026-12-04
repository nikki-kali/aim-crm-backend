// Total Booked Cases and Total Work in Progress, emailed as one plain table
// after each Leadership Dashboard send (user request, 2026-12-01: send these
// to Melanie every time we get them, "like a table", with where each figure
// comes from). Recipients come from BOOKED_WIP_SUMMARY_TO (comma separated);
// unset means nothing is sent. A missing figure reads N/A, never $0.
//
// Every row names the date it covers (Evident sends a day's reports that
// evening New York time). Sources, as checked by hand on 2026-12-01:
// - booked that day and month to date: the dashboard's figures (labTotals);
// - booked year to date: "YTD Booked Cases - Nadine" totals row (arrival date),
//   NOT the dashboard's YTD Sales Value, which is billed plus the previous
//   system's revenue (the user called that version wrong);
// - WIP, KPI page: the This Month report's In Lab + On Hold (Prebooked left
//   out, as on the dashboard);
// - WIP, Cases Currently In Progress: that report's totals row. Evident skips
//   it some days (none on 2026-11-27), so the newest one is used, labelled
//   with its own date.
const { sendEmail } = require('../email')
const { parseTable, findCol, toNum } = require('./parseEvident')
const { thisMonthFor } = require('./labTotals')

const isNum = (n) => n !== null && n !== undefined && n !== '' && Number.isFinite(Number(n))
const money = (n) => (isNum(n) ? '$' + Math.round(Number(n)).toLocaleString('en-US') : 'N/A')
const count = (n) => (isNum(n) ? Number(n).toLocaleString('en-US') : 'N/A')
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const YTD_BOOKED = /^YTD Booked Cases\s*-\s*Nadine/i
const IN_PROGRESS = /^Cases Currently In Progress/i
// How far back a Cases Currently In Progress report may be (Friday's for Monday).
const MAX_WIP_AGE_DAYS = 4

function recipients() {
  return String(process.env.BOOKED_WIP_SUMMARY_TO || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''))
function dayShort(d) {
  if (!isDate(d)) return String(d || '')
  return new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
}
function dayLong(d) {
  if (!isDate(d)) return String(d || '')
  return new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}
const daysBetween = (a, b) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000

const newest = (msgs) => msgs.slice().sort((a, b) => (b.internalDate || 0) - (a.internalDate || 0))[0] || null

// Totals row of "YTD Booked Cases - Nadine" for runDate (or the newest before
// it in the same year): { date, count, value }, or null.
function ytdBookedFor(messages, runDate) {
  const m = newest((messages || []).filter((x) => isDate(x.date) && x.date <= runDate && x.date.slice(0, 4) === String(runDate).slice(0, 4) && YTD_BOOKED.test(String(x.subject || '').trim())))
  if (!m) return null
  const table = parseTable(m.html || '')
  if (!table || table.rows.length < 1) return null
  const { headers, rows } = table
  const valueCol = headers.indexOf(findCol(headers, 'Sales Value (Total)'))
  const countCol = headers.indexOf(findCol(headers, 'Cases (Total)'))
  if (valueCol < 0) return null
  const total = rows[rows.length - 1]
  return { date: m.date, value: toNum(total[valueCol]), count: countCol >= 0 ? toNum(total[countCol]) : null }
}

// Totals row of the newest "Cases Currently In Progress" no more than
// MAX_WIP_AGE_DAYS before runDate (a later one, e.g. Sunday's when runDate is
// Friday, is the more current snapshot): { date, count, value, aim, kh }.
function inProgressFor(messages, runDate) {
  const m = newest((messages || []).filter((x) => isDate(x.date) && daysBetween(x.date, runDate) <= MAX_WIP_AGE_DAYS && IN_PROGRESS.test(String(x.subject || '').trim())))
  if (!m) return null
  const table = parseTable(m.html || '')
  if (!table || table.rows.length < 1) return null
  const { headers, rows } = table
  const casesCol = headers.indexOf(findCol(headers, 'Cases (in Lab)') || findCol(headers, 'Cases'))
  const valueCol = headers.indexOf(findCol(headers, 'Total WIP'))
  if (valueCol < 0) return null
  const pick = (r) => ({ count: casesCol >= 0 ? toNum(r[casesCol]) : null, value: toNum(r[valueCol]) })
  const total = pick(rows[rows.length - 1])
  const khRow = rows.slice(0, -1).find((r) => r.some((c) => /^kings$/i.test(String(c).trim())))
  const kh = khRow ? pick(khRow) : null
  const aim = kh ? { count: isNum(total.count) && isNum(kh.count) ? total.count - kh.count : null, value: total.value - kh.value } : null
  return { date: m.date, ...total, aim, kh }
}

// The figures. agg is the dashboard's aggregate; messages are the Evident
// emails it was built from. Pure.
function summaryFigures(agg, messages = []) {
  const runDate = agg && agg.runDate
  const lt = (agg && agg.labTotals) || {}
  const nj = lt.newJobs || {}
  const pick = (x) => (x && isNum(x.value) ? { value: Number(x.value), count: isNum(x.count) ? Number(x.count) : null, source: x.source || null } : null)

  const inLab = lt.inLab || null
  const onHold = lt.onHold || null
  const tm = isDate(runDate) ? thisMonthFor(messages, runDate) : null
  const kpiWip = inLab && onHold && isNum(inLab.thisMonth) && isNum(inLab.nextMonth) && isNum(onHold.value)
    ? {
        value: Number(inLab.thisMonth) + Number(inLab.nextMonth) + Number(onHold.value),
        count: isNum(inLab.count) && isNum(onHold.count) ? Number(inLab.count) + Number(onHold.count) : null,
        inLab: { value: Number(inLab.thisMonth) + Number(inLab.nextMonth), count: isNum(inLab.count) ? Number(inLab.count) : null },
        onHold: { value: Number(onHold.value), count: isNum(onHold.count) ? Number(onHold.count) : null },
        reportDate: tm ? tm.reportDate : null,
        when: tm ? tm.source : null,
      }
    : null

  // Billed: exactly the dashboard's Today "Billed" and "Billed (MTD)" cards,
  // with no fallback (the dashboard shows N/A rather than report #40's MTD).
  const es = (agg && agg.eviSmart) || {}
  return {
    runDate,
    billedDay: isNum(es.dailyBilledValue) ? Number(es.dailyBilledValue) : null,
    billedMtd: isNum(es.mtdBilledValue) ? Number(es.mtdBilledValue) : null,
    bookedDay: pick(nj.day),
    bookedMtd: pick(nj.mtd),
    ytd: isDate(runDate) ? ytdBookedFor(messages, runDate) : null,
    kpiWip,
    inProgress: isDate(runDate) ? inProgressFor(messages, runDate) : null,
  }
}

function buildBookedWipSummary(agg, messages = []) {
  const f = summaryFigures(agg, messages)
  const day = dayShort(f.runDate)
  const daySource = f.bookedDay && f.bookedDay.source === 'thisMonth'
    ? 'Evident "This Month" report, New Jobs line for that day'
    : 'Evident "Cases Booked Today" report, by booking date'
  const mtdSource = f.bookedMtd && f.bookedMtd.source === 'report114'
    ? 'Evident "Booked This Month" report (report 114), by booking date'
    : 'Evident "MTD Booked Daily Update" (Report 12), by booking date'
  const kpiWhen = f.kpiWip && f.kpiWip.reportDate
    ? (f.kpiWip.when === 'evening' ? `${dayShort(f.kpiWip.reportDate)}, end of day` : `${dayShort(f.kpiWip.reportDate)}, morning`)
    : 'This Month report'
  const ip = f.inProgress

  // Order as the user listed it (2026-12-04): day booked (cases + value), day
  // billed, month booked (cases + value), MTD Sales (Work in Progress), MTD
  // billed; then year-to-date booked and Evident's separate WIP report.
  const notApplicable = '' // billed has no case count
  const rows = [
    [`Daily Total Booked Cases: ${day}`, count(f.bookedDay && f.bookedDay.count), money(f.bookedDay && f.bookedDay.value), daySource],
    [`Daily Billed: ${day}`, notApplicable, money(f.billedDay), 'Evident\'s daily billed report (the Leadership Dashboard\'s "Billed" for the day)'],
    [`MTD Booked Cases (through ${day})`, count(f.bookedMtd && f.bookedMtd.count), money(f.bookedMtd && f.bookedMtd.value), mtdSource],
    [`MTD Sales (Work in Progress) (${kpiWhen})`, count(f.kpiWip && f.kpiWip.count), money(f.kpiWip && f.kpiWip.value),
      f.kpiWip
        ? `Evident "This Month" (KPI) report: In Lab ${money(f.kpiWip.inLab.value)} (${count(f.kpiWip.inLab.count)} cases) + On Hold ${money(f.kpiWip.onHold.value)} (${count(f.kpiWip.onHold.count)} cases)`
        : 'Evident "This Month" (KPI) report: In Lab + On Hold'],
    [`MTD Billed (through ${day})`, notApplicable, money(f.billedMtd), 'Evident "This Month" (KPI) report, Invoices this month (the Leadership Dashboard\'s "Billed (MTD)")'],
    [`Total Booked Cases: year to date (through ${f.ytd ? dayShort(f.ytd.date) : day})`, count(f.ytd && f.ytd.count), money(f.ytd && f.ytd.value), 'Evident "YTD Booked Cases - Nadine", by arrival date, since the lab moved to Evident'],
    [`Total WIP: Cases Currently In Progress (${ip ? dayShort(ip.date) : day})`, count(ip && ip.count), money(ip && ip.value),
      ip && ip.aim && ip.kh
        ? `Evident's separate WIP report: AIM ${count(ip.aim.count)} cases / ${money(ip.aim.value)}, Kings Highway ${count(ip.kh.count)} cases / ${money(ip.kh.value)}`
        : "Evident's separate WIP report"],
  ]
  const cell = 'border:1px solid #cbd5e1;padding:6px 8px;font-family:Arial,Helvetica,sans-serif;font-size:13px;vertical-align:top'
  const head = `${cell};background:#f1f5f9;font-weight:bold;text-align:left`
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#0f172a">
<p style="margin:0 0 12px">Booked Cases and Work in Progress for ${esc(dayLong(f.runDate))}:</p>
<table cellpadding="0" cellspacing="0" style="border-collapse:collapse">
  <tr><th style="${head}">Report</th><th style="${head};text-align:right">Cases</th><th style="${head};text-align:right">Value</th><th style="${head}">Where it comes from</th></tr>
${rows.map(([r, c, v, s]) => `  <tr><td style="${cell};font-weight:bold">${esc(r)}</td><td style="${cell};text-align:right;white-space:nowrap">${c}</td><td style="${cell};text-align:right;white-space:nowrap">${v}</td><td style="${cell}">${esc(s)}</td></tr>`).join('\n')}
</table>
<p style="margin:12px 0 0">All figures come from the reports Evident emails to media@aimdentallab.com, the same ones behind the Leadership Dashboard.</p>
</body></html>`

  return { subject: `Booked Cases & WIP - ${dayLong(f.runDate)}`, html, figures: f }
}

// Sends the table to BOOKED_WIP_SUMMARY_TO (or `to`). Never throws: the
// dashboard has already gone out by the time this runs.
async function sendBookedWipSummary(agg, { to, messages = [] } = {}) {
  const list = to || recipients()
  if (!list.length) return { sent: false, reason: 'no recipients' }
  try {
    const { subject, html } = buildBookedWipSummary(agg, messages)
    await sendEmail({ to: list, bcc: ['media@aimdentallab.com'], subject, html })
    console.log(`[booked-wip-summary] sent to ${list.join(', ')}`)
    return { sent: true, subject }
  } catch (err) {
    console.error(`[booked-wip-summary] send failed: ${err.message}`)
    return { sent: false, reason: err.message }
  }
}

module.exports = { buildBookedWipSummary, sendBookedWipSummary, summaryFigures, ytdBookedFor, inProgressFor }
