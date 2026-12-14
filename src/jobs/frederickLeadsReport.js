// Frederick's leads report (services/repLeadsReport.js), Monday, Wednesday and
// Friday mornings New York time (user, 2026-12-15), started by a cron-job.org
// timer calling POST /api/cron/frederick-leads-report after the 7:00 AM Evident
// CRM sync. Like Yoel's follow-up it sends at most once a day, and not at all
// if the run record can't be written. With no leads in the CRM yet it sends
// nothing and stays quiet.
const { claimJobRun, releaseJobRun, todayEt } = require('../services/cronRuns')
const { sendEmail } = require('../services/email')
const { APPROVER_EMAIL } = require('../services/reportApproval')
const { SEND_WEEKDAYS } = require('../services/yoelDoctorFollowup')
const { sendFrederickLeadsReport } = require('../services/repLeadsReport')
const { previousBusinessDay } = require('./yoelDoctorFollowup')

const JOB = 'frederick-leads-report'

// On hold until Elizabeth approves the report (user, 2026-12-15): the timer
// runs but nothing goes to Frederick. Set to true once she has approved it.
const APPROVED = false

const escapeHtml = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))
const alertByEmail = (text) => sendEmail({ to: [APPROVER_EMAIL], subject: "Frederick's leads report was NOT sent", html: `<p>${escapeHtml(text)}</p>` })

async function runFrederickLeadsReportJob({ source = 'cron', today = todayEt(), approved = APPROVED, send = sendFrederickLeadsReport, alertApprover = alertByEmail, claim = claimJobRun, release = releaseJobRun } = {}) {
  if (!approved) {
    console.log(`[${JOB}] ${today}: on hold until approved; nothing sent (${source})`)
    return 'awaiting-approval'
  }
  if (!SEND_WEEKDAYS.has(new Date(`${today}T00:00:00Z`).getUTCDay())) {
    console.log(`[${JOB}] ${today} is not a Monday, Wednesday or Friday; nothing to send (${source})`)
    return 'not-a-send-day'
  }
  if (!(await claim(JOB, today, source, undefined, { failOpen: false }))) {
    console.log(`[${JOB}] already sent for ${today}, or the run record could not be written; not sending (${source})`)
    return 'already-ran'
  }
  const asOf = previousBusinessDay(today)
  try {
    const result = await send(asOf)
    if (!result.sent) {
      await release(JOB, today)
      console.log(`[${JOB}] ${today}: not sent (${result.reason})`)
      return 'not-sent'
    }
    console.log(`[${JOB}] ${today}: sent "${result.subject}" (${JSON.stringify(result.counts)})`)
    return 'sent'
  } catch (err) {
    console.error(`[${JOB}] run failed:`, err)
    await release(JOB, today)
    try { await alertApprover(`Frederick's leads report for ${asOf} failed: ${err.message}`) } catch (_) { /* already logged */ }
    return 'failed'
  }
}

module.exports = { runFrederickLeadsReportJob }
