// Ben's follow-up on Yoel Klein's doctors (services/yoelDoctorFollowup.js),
// Monday, Wednesday and Friday mornings New York time (user, 2026-12-08).
// Started by a cron-job.org timer calling POST /api/cron/yoel-doctor-followup
// after the 7:00 AM Evident CRM sync, so the cases are current through the
// last business day.
//
// Goes to people outside this session's inbox (Ben, Yoel, Elizabeth's
// office), so it sends at most once a day and not at all if the run record
// can't be written; any other day of the week does nothing.
const { claimJobRun, releaseJobRun, todayEt } = require('../services/cronRuns')
const { sendEmail } = require('../services/email')
const { APPROVER_EMAIL } = require('../services/reportApproval')
const { SEND_WEEKDAYS, sendYoelFollowup } = require('../services/yoelDoctorFollowup')

const JOB = 'yoel-doctor-followup'

const weekdayOf = (iso) => new Date(`${iso}T00:00:00Z`).getUTCDay()

// The business day before `iso` (Monday -> Friday). Pure.
function previousBusinessDay(iso) {
  const d = new Date(`${iso}T00:00:00Z`)
  do d.setUTCDate(d.getUTCDate() - 1)
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6)
  return d.toISOString().slice(0, 10)
}

async function runYoelDoctorFollowupJob({ source = 'cron', today = todayEt(), send = sendYoelFollowup, alertApprover, claim = claimJobRun, release = releaseJobRun } = {}) {
  if (!SEND_WEEKDAYS.has(weekdayOf(today))) {
    console.log(`[${JOB}] ${today} is not a Monday, Wednesday or Friday; nothing to send (${source})`)
    return 'not-a-send-day'
  }
  const alert = alertApprover || ((text) => sendEmail({ to: [APPROVER_EMAIL], subject: "Yoel's doctor follow-up was NOT sent to Ben", html: `<p>${String(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</p>` }))
  if (!(await claim(JOB, today, source, undefined, { failOpen: false }))) {
    console.log(`[${JOB}] already sent for ${today}, or the run record could not be written; not sending (${source})`)
    return 'already-ran'
  }
  const asOf = previousBusinessDay(today)
  try {
    const result = await send(asOf)
    if (!result.sent) {
      await release(JOB, today)
      await alert(`Yoel's doctor follow-up for ${asOf} was NOT sent: ${result.reason}.`)
      console.log(`[${JOB}] ${today}: not sent (${result.reason})`)
      return 'not-sent'
    }
    console.log(`[${JOB}] ${today}: sent "${result.subject}" (${JSON.stringify(result.counts)})`)
    return 'sent'
  } catch (err) {
    console.error(`[${JOB}] run failed:`, err)
    await release(JOB, today)
    try { await alert(`Yoel's doctor follow-up for ${asOf} failed: ${err.message}`) } catch (_) { /* already logged */ }
    return 'failed'
  }
}

module.exports = { runYoelDoctorFollowupJob, previousBusinessDay }
