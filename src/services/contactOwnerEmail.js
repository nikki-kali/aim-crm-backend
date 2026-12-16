// Daily direct email to each person holding GNYDM show contacts (Ben through
// Elizabeth, 2026-12-14; user, 2026-12-15: sent from the AIM CRM address, not
// from media@'s Gmail). The Google Sheet "GNYDM2026 Leads by Origin" keeps the
// running list and writes each email
// (docs/gnydm-owner-emails-apps-script.gs); this only sends it. Who it goes to
// is fixed here, so the sheet's secret can't be used to email anyone else.
const { claimJobRun, releaseJobRun, todayEt } = require('./cronRuns')
const { sendEmail } = require('./email')

const REPLY_TO = 'media@aimdentallab.com' // the CRM's own address is noreply@
const BCC = ['execassistant@aimdentallab.com', 'media@aimdentallab.com']
const OWNERS = {
  Usher: { to: 'ushyklein8@gmail.com' },
  Yoel: { to: 'yoel@khdentallab.com', cc: ['melai.rom@gmail.com'] }, // Melanie (user, 2026-12-15)
  Stephen: { to: 'stephenm@aimdentallab.com' },
  Frederick: { to: 'frederick@aimdentallab.com' },
}

// Returns 'sent', 'preview' (media@ only) or 'already-sent' (once a day each).
async function sendContactOwnerEmail({ owner, subject, html, preview = false } = {}, { today = todayEt(), send = sendEmail, claim = claimJobRun, release = releaseJobRun } = {}) {
  const who = Object.hasOwn(OWNERS, owner) ? OWNERS[owner] : null
  if (!who || typeof subject !== 'string' || !subject.trim() || typeof html !== 'string' || !html.trim()) {
    throw Object.assign(new Error('owner, subject and html are required'), { status: 400 })
  }
  if (preview) {
    await send({ to: [REPLY_TO], subject: `[PREVIEW for ${owner}] ${subject}`, html, replyTo: REPLY_TO })
    return 'preview'
  }
  const job = `contact-owner-${owner.toLowerCase()}`
  if (!(await claim(job, today, 'external', undefined, { failOpen: false }))) return 'already-sent'
  try {
    await send({ to: [who.to], ...(who.cc ? { cc: who.cc } : {}), bcc: BCC, subject, html, replyTo: REPLY_TO })
  } catch (err) {
    await release(job, today)
    throw err
  }
  return 'sent'
}

module.exports = { sendContactOwnerEmail, OWNERS, BCC, REPLY_TO }
