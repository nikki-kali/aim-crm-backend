// Booked Cases & WIP table to Melanie every weekday at 5:00 PM New York,
// which is 6:00 AM Manila (user, 2026-12-04, after approving the preview).
// Started by a cron-job.org timer (docs/scheduled-jobs.md, timer 10) at 5:00
// and again at 5:15 PM: one send per report day, so the second call only
// retries a run that did not send.
//
// At 5 PM New York that day's Evident emails are not in yet (they come
// around 8 PM), so the table covers the last business day, the same day as
// that morning's Leadership Dashboard.
//
// Never sends a table of missing figures: if the day's booked figures or the
// work in progress are missing (an Evident outage, a holiday), nothing goes
// to Melanie and the approver is told instead.
const { claimJobRun, releaseJobRun } = require('../services/cronRuns')
const { sendEmail } = require('../services/email')
const { APPROVER_EMAIL } = require('../services/reportApproval')
const { summaryFigures, sendBookedWipSummary } = require('../services/evidentReport/bookedWipSummary')

const BOOKED_WIP_DAILY_TO = ['melairom@gmail.com']

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

// The figures without which the table is not worth sending.
function missingFigures(f) {
  const missing = []
  if (!f.bookedDay) missing.push('Daily Total Booked Cases')
  if (!f.bookedMtd) missing.push('MTD Booked Cases')
  if (!f.kpiWip) missing.push('MTD Sales (Work in Progress)')
  return missing
}

// Pure orchestration, every outside effect passed in (tested without Gmail
// or mail). Returns 'sent', 'missing-figures' or 'failed'.
async function runBookedWipDaily({ build, send, alertApprover }) {
  const { aggregate, messages } = await build()
  const missing = missingFigures(summaryFigures(aggregate, messages))
  if (missing.length) {
    await alertApprover(`The Booked Cases & WIP table for ${aggregate.runDate} was NOT sent to Melanie: ${missing.join(', ')} missing from the Evident emails.`)
    return 'missing-figures'
  }
  const result = await send(aggregate, messages)
  if (!result.sent) {
    await alertApprover(`The Booked Cases & WIP table for ${aggregate.runDate} was NOT sent to Melanie: ${result.reason}.`)
    return 'failed'
  }
  return 'sent'
}

async function runBookedWipSummaryJob({ source = 'cron', force = false } = {}) {
  // Required here, not at the top: evidentReport/index.js pulls in the whole
  // dashboard pipeline, and this keeps the module light for its tests.
  const { buildBookedWipAggregate, lastBusinessDayEasternDateString } = require('../services/evidentReport')
  const day = lastBusinessDayEasternDateString()
  if (!force && !(await claimJobRun('booked-wip-summary', day, source))) {
    console.log(`[booked-wip-summary] already sent for ${day}, skipping (${source})`)
    return 'already-ran'
  }
  try {
    const outcome = await runBookedWipDaily({
      build: buildBookedWipAggregate,
      send: (agg, messages) => sendBookedWipSummary(agg, { to: BOOKED_WIP_DAILY_TO, messages }),
      alertApprover: (reason) => sendEmail({ to: [APPROVER_EMAIL], subject: 'Booked Cases & WIP was NOT sent to Melanie', html: `<p>${escapeHtml(reason)}</p>` }),
    })
    // Only a send uses up the day; anything else may retry at 5:15.
    if (outcome !== 'sent') await releaseJobRun('booked-wip-summary', day)
    console.log(`[booked-wip-summary] ${day}: ${outcome}`)
    return outcome
  } catch (err) {
    console.error('[booked-wip-summary] run failed:', err)
    await releaseJobRun('booked-wip-summary', day)
    return 'failed'
  }
}

module.exports = { runBookedWipDaily, runBookedWipSummaryJob, missingFigures, BOOKED_WIP_DAILY_TO }
