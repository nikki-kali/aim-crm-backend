// Booked Cases & WIP table to Melanie at 6:00 AM Manila, Tuesday to
// Saturday (user, 2026-12-04, after approving the preview). Started by the
// cron-job.org timer "AIM Booked & WIP to Melanie (6 AM Manila)" at 6:00 and
// again at 6:15 AM Manila (time zone Asia/Manila, so no daylight-saving
// shift): one send per report day, so the second call only retries a run
// that did not send.
//
// 6 AM Manila is 5 PM New York (6 PM in summer), before that day's Evident
// emails (around 8 PM), so the table covers the last business day, the same
// day as that morning's Leadership Dashboard.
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

// `force` from the cron route is ignored: this goes to someone outside the
// company, so it never sends twice for a day, and if the run record can't be
// written it does not send at all (the 6:15 call retries).
async function runBookedWipSummaryJob({ source = 'cron' } = {}) {
  // Required here, not at the top: evidentReport/index.js pulls in the whole
  // dashboard pipeline, and this keeps the module light for its tests.
  const { buildBookedWipAggregate, lastBusinessDayEasternDateString } = require('../services/evidentReport')
  const day = lastBusinessDayEasternDateString()
  if (!(await claimJobRun('booked-wip-summary', day, source, undefined, { failOpen: false }))) {
    console.log(`[booked-wip-summary] already sent for ${day}, or the run record could not be written; not sending (${source})`)
    return 'already-ran'
  }
  try {
    const outcome = await runBookedWipDaily({
      build: buildBookedWipAggregate,
      send: (agg, messages) => sendBookedWipSummary(agg, { to: BOOKED_WIP_DAILY_TO, messages }),
      alertApprover: (reason) => sendEmail({ to: [APPROVER_EMAIL], subject: 'Booked Cases & WIP was NOT sent to Melanie', html: `<p>${escapeHtml(reason)}</p>` }),
    })
    // Only a send uses up the day; anything else may retry at 6:15.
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
