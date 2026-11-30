// Total Booked Cases and Total Work in Progress, emailed as one plain table
// after each Leadership Dashboard send (user request, 2026-12-01: send these
// to Melanie every time we get them, "like a table", with where each figure
// comes from). Same day's figures as the dashboard, so the two always agree.
// Recipients come from BOOKED_WIP_SUMMARY_TO (comma separated); unset means
// nothing is sent. A missing figure reads N/A, never $0.
const { sendEmail } = require('../email')
const { LEGACY_YTD_REVENUE_ADJUSTMENT } = require('../clientRevenue')

const isNum = (n) => n !== null && n !== undefined && Number.isFinite(Number(n))
const money = (n) => (isNum(n) ? '$' + Math.round(Number(n)).toLocaleString('en-US') : 'N/A')
const count = (n) => (isNum(n) ? Number(n).toLocaleString('en-US') : 'N/A')

function recipients() {
  return String(process.env.BOOKED_WIP_SUMMARY_TO || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function dayLabel(runDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(runDate || ''))) return String(runDate || '')
  return new Date(`${runDate}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}

// The figures, pulled out of the dashboard's aggregate. Pure.
function summaryFigures(agg) {
  const lt = (agg && agg.labTotals) || {}
  const nj = lt.newJobs || {}
  const es = (agg && agg.eviSmart) || {}
  const pick = (x) => (x && isNum(x.value) ? { value: Number(x.value), count: isNum(x.count) ? Number(x.count) : null, source: x.source || null } : null)

  const inLab = lt.inLab || null
  const onHold = lt.onHold || null
  const kpiWip = inLab && onHold && isNum(inLab.thisMonth) && isNum(inLab.nextMonth) && isNum(onHold.value)
    ? {
        value: Number(inLab.thisMonth) + Number(inLab.nextMonth) + Number(onHold.value),
        count: isNum(inLab.count) && isNum(onHold.count) ? Number(inLab.count) + Number(onHold.count) : null,
      }
    : null

  const wipMissing = (agg && Array.isArray(agg.missing) ? agg.missing : []).includes('Cases Currently In Progress')
  const w = agg && agg.wip
  const inProgress = !wipMissing && w && isNum(w.value) ? { value: Number(w.value), count: isNum(w.cases) ? Number(w.cases) : null } : null

  return {
    runDate: agg && agg.runDate,
    bookedDay: pick(nj.day),
    bookedMtd: pick(nj.mtd),
    ytd: isNum(es.ytdTotalSalesValue) ? Number(es.ytdTotalSalesValue) + LEGACY_YTD_REVENUE_ADJUSTMENT : null,
    kpiWip,
    inProgress,
  }
}

function buildBookedWipSummary(agg) {
  const f = summaryFigures(agg)
  const day = dayLabel(f.runDate)
  const mtdSource = f.bookedMtd && f.bookedMtd.source === 'report114'
    ? 'Evident report 114 (a booking-date copy of Report 10), counted by booking date'
    : 'Evident Report 12, counted by booking date'
  const rows = [
    ['Total Booked Cases: Today', count(f.bookedDay && f.bookedDay.count), money(f.bookedDay && f.bookedDay.value), 'Evident Report 10, the cases booked that day'],
    ['Total Booked Cases: Month to date', count(f.bookedMtd && f.bookedMtd.count), money(f.bookedMtd && f.bookedMtd.value), mtdSource],
    ['Total Booked Cases: Year to date', 'n/a', money(f.ytd), `Evident's "YTD Billed Cases" report plus ${money(LEGACY_YTD_REVENUE_ADJUSTMENT)} from the previous system (billed, not booked; Evident sends no year-to-date case count)`],
    ['Total WIP: KPI page', count(f.kpiWip && f.kpiWip.count), money(f.kpiWip && f.kpiWip.value), `Evident's "This Month" (KPI) report: In Lab plus On Hold`],
    ['Total WIP: Cases Currently In Progress', count(f.inProgress && f.inProgress.count), money(f.inProgress && f.inProgress.value), `Evident's separate WIP report; counted differently, so it can differ from the KPI total`],
  ]
  const cell = 'border:1px solid #cbd5e1;padding:6px 8px;font-family:Arial,Helvetica,sans-serif;font-size:13px;vertical-align:top'
  const head = `${cell};background:#f1f5f9;font-weight:bold;text-align:left`
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#0f172a">
<p style="margin:0 0 12px">Booked Cases and WIP for ${day}:</p>
<table cellpadding="0" cellspacing="0" style="border-collapse:collapse">
  <tr><th style="${head}">Report</th><th style="${head};text-align:right">Cases</th><th style="${head};text-align:right">Value</th><th style="${head}">Where it comes from</th></tr>
${rows.map(([r, c, v, s]) => `  <tr><td style="${cell};font-weight:bold">${r}</td><td style="${cell};text-align:right;white-space:nowrap">${c}</td><td style="${cell};text-align:right;white-space:nowrap">${v}</td><td style="${cell}">${s.replace(/"/g, '&quot;')}</td></tr>`).join('\n')}
</table>
<p style="margin:12px 0 0">All figures come from the reports Evident emails to media@ each weekday, the same ones behind the Leadership Dashboard.</p>
</body></html>`

  return { subject: `Booked Cases & WIP - ${day}`, html, figures: f }
}

// Sends the table to BOOKED_WIP_SUMMARY_TO (or `to`). Never throws: the
// dashboard has already gone out by the time this runs.
async function sendBookedWipSummary(agg, { to } = {}) {
  const list = to || recipients()
  if (!list.length) return { sent: false, reason: 'no recipients' }
  try {
    const { subject, html } = buildBookedWipSummary(agg)
    await sendEmail({ to: list, bcc: ['media@aimdentallab.com'], subject, html })
    console.log(`[booked-wip-summary] sent to ${list.join(', ')}`)
    return { sent: true, subject }
  } catch (err) {
    console.error(`[booked-wip-summary] send failed: ${err.message}`)
    return { sent: false, reason: err.message }
  }
}

module.exports = { buildBookedWipSummary, sendBookedWipSummary, summaryFigures }
