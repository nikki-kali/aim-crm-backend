const cron = require('node-cron')
const { syncEvidentMiddayForDate, MIDDAY_OPEN_SUBJECT } = require('../services/evidentCaseSync')
const { claimJobRun, releaseJobRun, todayEt } = require('../services/cronRuns')
const { sendEmail } = require('../services/email')
const { APPROVER_EMAIL } = require('../services/reportApproval')
const { notifyCaseSubscribers, enabled: statusEmailsEnabled } = require('../services/caseStatusEmails')
const { notifyNewCasesForRequests } = require('../services/caseTrackingRequests')
const { pendingDates, appliedDates } = require('./evidentCrmSync')

// The midday Evident -> CRM update (user, 2026-12-09): a second update each
// weekday afternoon, so case statuses and new cases reach the CRM (and the
// doctors' tracking emails) the same day. It reads one report,
// "Open Cases (Midday) - AIM CRM", a copy of Open Cases that Evident sends at
// 1 PM Central; the existing reports were not changed. It saves status changes
// and new cases only: closures and billing stay with the morning sync, which
// reads the full evening reports.
//
// Off unless EVIDENT_MIDDAY_SYNC_ENABLED is 'true' (and EVIDENT_CASE_SYNC_APPLY,
// since it only ever writes). It waits until the morning sync has applied
// every earlier day: applying today's snapshot first and an older evening
// report after it would put older statuses back.
const JOB = 'evident-midday-sync'

const enabled = () => process.env.EVIDENT_MIDDAY_SYNC_ENABLED === 'true' && process.env.EVIDENT_CASE_SYNC_APPLY === 'true'

async function runEvidentMiddaySyncJob({ source = 'cron', force = false, deps = {} } = {}) {
  if (!(deps.enabled ? deps.enabled() : enabled())) return 'disabled'
  const day = deps.today || todayEt()
  const claim = deps.claim || claimJobRun
  const release = deps.release || releaseJobRun
  const sync = deps.sync || syncEvidentMiddayForDate
  const alert = deps.alert || ((msg) => sendEmail({ to: [APPROVER_EMAIL], ...msg }))

  const behind = pendingDates(day, await (deps.appliedDates || appliedDates)())
  if (behind.length) {
    console.log(`[evident-midday-sync] the morning sync has not applied ${behind.join(', ')} yet; skipping today's midday update`)
    return 'waiting-for-morning-sync'
  }
  if (!force && !(await claim(JOB, day, source))) return 'already-ran'

  let summary
  try {
    summary = await sync(day, { apply: true })
  } catch (err) {
    await release(JOB, day)
    console.error('[evident-midday-sync] failed:', err)
    try {
      await alert({
        subject: `CRM midday case update failed (${day})`,
        html: `<p style="font:14px/1.5 Arial">The midday Evident to CRM case update did not save anything. The next morning's sync still brings everything up to date.</p><p style="font:13px/1.5 Arial;color:#b42318">${String(err.message || err).replace(/[&<>]/g, '')}</p>`,
      })
    } catch (e) {
      console.error('[evident-midday-sync] alert email failed:', e)
    }
    return 'failed'
  }
  if (!summary.found) {
    // Not recorded as run, so a later trigger the same day can still pick it up.
    await release(JOB, day)
    console.log(`[evident-midday-sync] no "${MIDDAY_OPEN_SUBJECT}" email for ${day} yet`)
    return 'no-email'
  }
  console.log('[evident-midday-sync] done:', JSON.stringify(summary))

  if (deps.statusEmailsEnabled ? deps.statusEmailsEnabled() : statusEmailsEnabled()) {
    const send = deps.sendToDoctor || ((msg) => sendEmail(msg))
    for (const [what, fn] of [['new-case tracking emails', deps.notifyNew || notifyNewCasesForRequests], ['case status emails', deps.notify || notifyCaseSubscribers]]) {
      try {
        console.log(`[evident-midday-sync] ${what}:`, JSON.stringify(await fn({ send, today: day })))
      } catch (err) {
        console.error(`[evident-midday-sync] ${what} failed:`, err)
      }
    }
  }
  return 'ran'
}

// Weekdays 2:45 PM New York (the "AIM · 2:45 PM CRM midday update" cron-job.org
// timer is the main trigger; the server may be asleep then, so this is the backup).
// The 1 PM Central email reached media@ at 2:12 PM New York on its first day
// (2026-12-09), so 2:45 leaves a margin.
function startEvidentMiddaySyncScheduler() {
  cron.schedule('45 14 * * 1-5', () => runEvidentMiddaySyncJob({ source: 'cron' }), { timezone: 'America/New_York' })
  console.log('[evident-midday-sync] job registered')
}

module.exports = { runEvidentMiddaySyncJob, startEvidentMiddaySyncScheduler, JOB }
