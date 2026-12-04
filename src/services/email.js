const { Resend } = require('resend')
const { emailShell } = require('./evidentReport/buildReport')

// FRONTEND_URL supports a comma-separated list (see app.js's CORS setup) so
// multiple allowed origins can coexist during a domain migration — but a
// link inside an email needs exactly one URL, not the raw multi-value
// string glued onto a path. Every email CTA button should build its href
// through this, not `process.env.FRONTEND_URL` directly.
// Doctor and rep names come from the database, so they are escaped before
// going into email HTML.
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

function primaryFrontendUrl() {
  return (process.env.FRONTEND_URL || '').split(',')[0].trim() || '#'
}

let resend

function getResend() {
  if (!resend) resend = new Resend(process.env.RESEND_API_KEY)
  return resend
}

// Brevo's transactional send API is HTTPS (api.brevo.com), unlike SMTP —
// tried a Gmail SMTP fallback first, but Render's outbound network times out
// on port 465 (ETIMEDOUT/CONN, confirmed in logs), so plain SMTP is a dead
// end on this host. Brevo's API key + a verified aimdentallab.com sender
// (info@) already exist and are proven working (same account the newsletter
// signup sync in routes/newsletter.js already uses), so it works as a
// fallback while Resend's domain verification is stuck pending.
async function sendViaBrevo({ to, subject, html, cc, bcc, attachments, replyTo, headers }) {
  // `to` may be a single address or an array — Resend accepts either
  // directly, but Brevo wants an array of {email} objects regardless, so
  // normalize here rather than assuming a single string (a multi-recipient
  // `to` used to silently break this fallback path with a 400).
  const toList = (Array.isArray(to) ? to : [to]).filter(Boolean)
  if (toList.length === 0) toList.push(process.env.ALERT_EMAIL)
  const bccList = (Array.isArray(bcc) ? bcc : [bcc]).filter(Boolean)

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': process.env.BREVO_API_KEY,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      sender: { name: 'Aim Dental CRM', email: 'info@aimdentallab.com' },
      to: toList.map((email) => ({ email })),
      ...(replyTo ? { replyTo: { email: replyTo } } : {}),
      ...(headers ? { headers } : {}),
      ...(cc?.length ? { cc: cc.map((email) => ({ email })) } : {}),
      ...(bccList.length ? { bcc: bccList.map((email) => ({ email })) } : {}),
      subject,
      htmlContent: html,
      // Brevo wants base64 text, unlike Resend which takes a raw Buffer —
      // converted here rather than at the call site so callers only ever
      // deal in Buffers.
      ...(attachments?.length
        ? { attachment: attachments.map((a) => ({ name: a.filename, content: a.content.toString('base64') })) }
        : {}),
    }),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Brevo send failed (${res.status}): ${body}`)
  }
}

// attachments: [{ filename, content: Buffer, contentType? }] — content type
// is inferred from filename if omitted. Used by routes/scanSubmission.js to
// forward a doctor's uploaded scan files straight through in the staff
// notification email; every other call site omits this.
// `headers` (optional): extra mail headers, e.g. { 'In-Reply-To': id, References: id }
// so a reply lands on an existing thread.
async function sendEmail({ to, subject, html, cc, bcc, attachments, replyTo, headers }) {
  const client = getResend()
  const from = process.env.RESEND_FROM || 'Aim Dental CRM <onboarding@resend.dev>'
  const { error } = await client.emails.send({
    from,
    to: to || process.env.ALERT_EMAIL,
    ...(replyTo ? { replyTo } : {}),
    ...(headers ? { headers } : {}),
    ...(cc?.length ? { cc } : {}),
    ...(bcc?.length ? { bcc } : {}),
    subject,
    html,
    ...(attachments?.length ? { attachments } : {}),
  })
  if (!error) return

  if (!process.env.BREVO_API_KEY) {
    throw new Error(error.message)
  }
  console.warn('sendEmail: Resend failed, falling back to Brevo —', error.message)
  await sendViaBrevo({ to, subject, html, cc, bcc, attachments, replyTo, headers })
}

function coldLeadEmail(leads) {
  const rows = leads.slice(0, 10).map(l =>
    `<tr>
      <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6">${l.doctor_name}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;color:#6b7280">${l.clinic_name || '—'}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;color:#f59e0b">
        ${l.last_contacted_at ? Math.floor((Date.now() - new Date(l.last_contacted_at)) / 86400000) + ' days ago' : 'Never'}
      </td>
    </tr>`
  ).join('')

  return emailWrapper(`
    <h2 style="color:#111;margin:0 0 8px">⚠ ${leads.length} Cold Lead${leads.length > 1 ? 's' : ''} Need Follow-up</h2>
    <p style="color:#6b7280;margin:0 0 24px">These leads have had no contact in 14+ days.</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px">
      <thead><tr style="background:#f9fafb">
        <th style="text-align:left;padding:8px 12px;color:#6b7280;font-weight:600">Doctor</th>
        <th style="text-align:left;padding:8px 12px;color:#6b7280;font-weight:600">Clinic</th>
        <th style="text-align:left;padding:8px 12px;color:#6b7280;font-weight:600">Last Contact</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
  `, 'View Leads')
}

function caseDueEmail(cases) {
  const rows = cases.map(c =>
    `<tr>
      <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;font-weight:600">${c.case_number}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6">${c.client_name}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;color:#ef4444">${c.due_date}</td>
    </tr>`
  ).join('')

  return emailWrapper(`
    <h2 style="color:#111;margin:0 0 8px">📅 ${cases.length} Case${cases.length > 1 ? 's' : ''} Due Within 2 Days</h2>
    <p style="color:#6b7280;margin:0 0 24px">Check status and prepare for delivery.</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px">
      <thead><tr style="background:#f9fafb">
        <th style="text-align:left;padding:8px 12px;color:#6b7280;font-weight:600">Case #</th>
        <th style="text-align:left;padding:8px 12px;color:#6b7280;font-weight:600">Client</th>
        <th style="text-align:left;padding:8px 12px;color:#6b7280;font-weight:600">Due Date</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
  `, 'View Cases')
}

function lostRecoveryEmail(leads) {
  const names = leads.slice(0, 5).map(l => `<li>${l.doctor_name} — lost ${Math.floor((Date.now() - new Date(l.updated_at)) / 86400000)} days ago</li>`).join('')
  return emailWrapper(`
    <h2 style="color:#111;margin:0 0 8px">🔄 ${leads.length} Lead${leads.length > 1 ? 's' : ''} Ready for Recovery</h2>
    <p style="color:#6b7280;margin:0 0 16px">These leads were marked Lost 30+ days ago and may be worth re-engaging.</p>
    <ul style="color:#374151;font-size:14px;line-height:1.8">${names}</ul>
  `, 'View Leads')
}

// Rotating weekly quote — mirrors Frontend/src/pages/Dashboard.jsx's
// MOTIVATIONAL list (kept in sync deliberately, same voice as the app's
// own greeting) but picked by ISO week number instead of day-of-week,
// since this email only ever sends on a Monday — a day-keyed pick would
// show the same line every single week.
const PUSH_QUOTES = [
  'Every no is one step closer to a yes.',
  'The best time to plant a tree was yesterday. The second best time is now.',
  'Consistency beats perfection every time.',
  'Small daily progress leads to big results.',
  'Your attitude determines your direction.',
  "Today's actions are tomorrow's results.",
  'Focus on progress, not perfection.',
]

function isoWeekNumber(d) {
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()))
  date.setUTCDate(date.getDate() + 4 - (date.getUTCDay() || 7))
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1))
  return Math.ceil((((date - yearStart) / 86400000) + 1) / 7)
}

// Color coding for the performance tier computeRepSummary derives (see
// services/weeklyRepReport.js) — `color` drives the status dot + focus-line
// text, `tint`/`border` the quiet left-accent callout under the header. No
// emoji — the dot already carries the signal, and a plain colored dot
// reads calmer/more deliberate across email clients than emoji rendering
// inconsistently between them.
const TIER_META = {
  green: { label: 'On track', color: '#15803d', tint: '#f3fbf6', border: '#bfe8cf' },
  amber: { label: 'Keep pushing', color: '#b45309', tint: '#fefaf1', border: '#f3ddab' },
  red:   { label: 'Time to reconnect', color: '#b91c1c', tint: '#fdf4f4', border: '#f0c9c9' },
}

// Header callout: pure status, one clause, no verb — the "what to do about
// it" lives entirely in the dedicated "Your 1% This Week" section below, so
// the two don't repeat each other.
function statusLine(tier, coldCount) {
  if (tier === 'green') return 'No cold leads, and momentum on the board this week.'
  if (tier === 'red') return `${coldCount} lead${coldCount !== 1 ? 's' : ''} need${coldCount === 1 ? 's' : ''} attention before ${coldCount === 1 ? 'it goes' : 'they go'} cold.`
  return 'A steady week — no fires, but room to build.'
}

// "Your 1% This Week" — one framing line stating the compounding-small-
// improvements idea outright (not just implied by a verb), plus 2-3
// concrete actions. Tier-specific so "what to do" always matches "how
// you're actually doing" rather than reading as generic filler.
function pushHeadline(tier) {
  if (tier === 'green') return "You're compounding well — keep the 1% rule going. Small, deliberate moves beat one big push:"
  if (tier === 'red') return "You don't need a big week — you need a 1% better one. Start here:"
  return "The 1% rule: a slightly better week beats a big one. Start here:"
}

// Per-rep weekly performance report. One clear status line up top (no
// competing badge/quote/paragraph), then a deliberate hierarchy rather than
// four identical KPI grids: Sales Value gets hero treatment (the number
// leadership actually cares about), This Week / This Month are quiet stat
// strips, Cold Leads is a plain list, and All-Time is a small footnote —
// not given equal weight to numbers that move week to week. Shared by the
// on-demand "email me my report" button (routes/reports.js POST
// /my-summary/email, self only, no cc) and the Monday-morning automated
// send to every rep (jobs/scheduler.js, cc'd to leadership) — same
// template, different recipients.
// Real brand tokens, pulled from the marketing site's own design system
// (~/Downloads/AIM Dental Laboratory website/src/index.css's @theme block —
// not reinvented here). `display` is used sparingly, for the one or two
// moments that should feel editorial (the title, the rep's name); `data` is
// the site's own convention for eyebrow labels and numeric figures (see
// TATWidget.jsx, DigitalBand.jsx), not just a font swap for its own sake.
// Every family lists a system fallback first in spirit — Outlook desktop
// ignores @font-face entirely and renders the fallback, so the fallback
// chain (Georgia / system sans / ui-monospace) has to carry the design on
// its own there.
const FONT_DISPLAY = "'Cormorant Garamond',Georgia,'Times New Roman',serif"
const FONT_BODY = "'DM Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif"
const FONT_DATA = "'DM Mono',ui-monospace,SFMono-Regular,Menlo,monospace"
const BRAND = {
  ink: '#10353f',
  slate: '#5b7a86',
  teal: '#06babe',
  deep: '#207290',
  tealMist: '#e6f9f9',
  blueMist: '#eaf3f7',
  skyBlue: '#a9cfe3', // lighter tint of `deep`, used only for the page wash
  gold: '#d9a441',
  success: '#059669',
}

function repReportEmail({ repName, dateLabel, monthLabel, lastMonthLabel, week, month, allTime, sales, tier, coldLeads, suggestions, test }) {
  const { ink, slate, teal, deep, gold } = BRAND
  const hairline = '#dcebe9'
  const t = TIER_META[tier] || TIER_META.amber
  const quote = PUSH_QUOTES[isoWeekNumber(new Date()) % PUSH_QUOTES.length]
  const mTotal = Number(month.leads_created)
  const mWon = Number(month.wins)
  const convo = mTotal > 0 ? Math.round(mWon / mTotal * 100) : null

  // Table-based layout throughout, not flexbox — Outlook desktop has never
  // supported CSS flexbox in HTML email, and Gmail's own draft/compose
  // view was observed silently dropping `display:flex` and
  // `linear-gradient` backgrounds too (verified against a real Gmail
  // draft: the header and stat rows collapsed with no spacing). Tables are
  // the one layout primitive every major email client renders consistently.
  // Every gradient background also gets a solid `bgcolor` attribute
  // fallback alongside the CSS gradient, for the same reason.
  // padding/margin/border in `opts.style` go on the <td> cells, not the
  // <table> element — email clients (this was the actual bug behind the
  // mangled Gmail render) don't reliably apply box-model CSS to <table>
  // itself, only to table cells.
  const row2 = (leftHtml, rightHtml, opts = {}) => `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr>
        <td style="text-align:left;vertical-align:${opts.valign || 'middle'};${opts.style || ''}">${leftHtml}</td>
        <td style="text-align:right;vertical-align:${opts.valign || 'middle'};white-space:nowrap;${opts.style || ''}">${rightHtml}</td>
      </tr>
    </table>`

  // Quiet stat strip — numbers stay ink by default, in the site's own
  // data face (DM Mono), the same treatment TATWidget.jsx gives its
  // turnaround-day figure. `color` is only passed for the one number per
  // row worth calling out, so color reads as signal, not decoration.
  // No vertical divider lines between columns — whitespace does the
  // separating instead, reads calmer than a row of hairlines.
  const statRow = (cells) => `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr>
        ${cells.map((c) => `
        <td width="${Math.floor(100 / cells.length)}%" style="text-align:center;padding:0 6px">
          <p style="margin:0;font-family:${FONT_DATA};font-size:21px;font-weight:500;color:${c.color || ink};letter-spacing:-.01em">${c.val}</p>
          <p style="margin:6px 0 0;font-family:${FONT_DATA};font-size:9.5px;color:${slate};text-transform:uppercase;letter-spacing:.08em">${c.label}</p>
        </td>`).join('')}
      </tr>
    </table>`

  // Eyebrow labels in the site's own data-face-uppercase-tracked-wide
  // convention (see "From AIM" / "Resources" in the real components) —
  // `color` defaults to slate, matching most of the site's own labels.
  const sectionLabel = (text, color = slate) => `<p style="margin:0 0 14px;font-family:${FONT_DATA};font-size:10px;font-weight:500;letter-spacing:.09em;text-transform:uppercase;color:${color}">${text}</p>`

  const coldRows = (coldLeads?.leads || []).map((l, i) => row2(
    `<p style="margin:0;font-size:13.5px;font-weight:600;color:${ink}">${l.doctor_name}</p>${l.clinic_name ? `<p style="margin:2px 0 0;font-size:12px;color:${slate}">${l.clinic_name}</p>` : ''}`,
    `<span style="font-family:${FONT_DATA};font-size:11px;font-weight:500;color:#b45309;background:#fefaf1;border-radius:999px;padding:4px 10px">${l.days_cold}d</span>`,
    { style: `padding:11px 0;${i > 0 ? `border-top:1px solid ${hairline}` : ''}` },
  )).join('')

  // A rep can have zero cold leads for two very different reasons: nothing
  // has gone stale (genuinely "caught up"), or nothing came in this week at
  // all (no leads, no cases) — there's simply nothing that could have gone
  // cold yet. The two aren't mutually exclusive with an existing cold-leads
  // list either — a rep can have old leads going stale *and* zero new
  // activity this week, so the "no pipeline" callout can appear alongside
  // the list, not just in its place.
  const noPipelineThisWeek = Number(week.leads_created) === 0 && Number(week.cases_created || 0) === 0
  const noPipelineCallout = noPipelineThisWeek ? `
    <p style="margin:${coldLeads?.count > 0 ? '10px' : '8px'} 0 0;font-size:12.5px;line-height:1.5;color:#9a5b12;background:#fefaf1;border-radius:10px;padding:9px 12px">No new leads or cases came in last week — pipeline needs fresh activity.</p>
  ` : ''

  const coldSection = coldLeads?.count > 0 ? `
    ${row2(sectionLabel('Cold Leads'), `<span style="font-family:${FONT_DATA};font-size:10.5px;color:#b91c1c;font-weight:500">${coldLeads.count} need${coldLeads.count === 1 ? 's' : ''} follow-up</span>`, { valign: 'top', style: 'padding-bottom:4px' })}
    ${coldLeads.count > coldLeads.leads.length ? `<p style="margin:0 0 6px;font-size:11px;color:${slate}">showing ${coldLeads.leads.length} oldest</p>` : ''}
    <div>${coldRows}</div>
    ${noPipelineCallout}
  ` : noPipelineThisWeek ? `
    ${row2(sectionLabel('Cold Leads'), `<span style="font-family:${FONT_DATA};font-size:10.5px;color:#9a5b12;font-weight:500">no new activity</span>`, { valign: 'top' })}
    ${noPipelineCallout}
  ` : `
    ${row2(sectionLabel('Cold Leads'), `<span style="font-family:${FONT_DATA};font-size:10.5px;color:${BRAND.success};font-weight:500">✓ all caught up</span>`, { valign: 'top' })}
  `

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@600;700&family=DM+Sans:wght@400;500;600;700&family=DM+Mono:wght@400;500&display=swap" rel="stylesheet">
</head>
<body style="margin:0;padding:0;background-color:${BRAND.deep};background-image:linear-gradient(160deg,${BRAND.skyBlue} 0%,${BRAND.deep} 100%);font-family:${FONT_BODY}">
<div style="max-width:600px;margin:40px auto;background:#fff;border-radius:24px;overflow:hidden;box-shadow:0 6px 28px rgba(32,114,144,.16)">

  ${test ? `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
    <tr>
      <td bgcolor="#fbbf24" style="background-color:#fbbf24;padding:10px 20px;text-align:center">
        <p style="margin:0;font-family:${FONT_DATA};font-size:11.5px;font-weight:500;letter-spacing:.08em;text-transform:uppercase;color:#78350f">⚠ Test send — not a real weekly report</p>
      </td>
    </tr>
  </table>
  ` : ''}

  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
    <tr>
      <td bgcolor="${teal}" style="background-color:${teal};background-image:linear-gradient(135deg,${teal},${deep});padding:34px 36px 28px">
        ${row2(
          `<h1 style="color:#fff;margin:0;font-family:${FONT_DISPLAY};font-size:30px;font-weight:700;letter-spacing:-.01em">Weekly Performance Report</h1>
           <p style="color:rgba(255,255,255,.92);margin:10px 0 0;font-family:${FONT_DISPLAY};font-size:17px;font-style:italic;font-weight:600">"${quote}"</p>
           <p style="color:rgba(255,255,255,.72);margin:12px 0 0;font-size:13px">${repName} &nbsp;·&nbsp; ${dateLabel}</p>`,
          `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="background:rgba(255,255,255,.15);border:1px solid rgba(255,255,255,.3);border-radius:999px"><tr>
             <td style="padding:7px 13px">
               <span style="display:inline-block;width:7px;height:7px;border-radius:50%;background-color:${t.color};font-size:0;line-height:0">&nbsp;</span>
               <span style="font-size:11.5px;font-weight:600;color:#fff">&nbsp;${t.label}</span>
             </td>
           </tr></table>`,
          { valign: 'top' },
        )}
      </td>
    </tr>
  </table>

  <div style="margin:30px 36px 0;padding:16px 19px;background:${t.tint};border:1px solid ${t.border};border-left:3px solid ${t.color};border-radius:4px 12px 12px 4px">
    <p style="margin:0;font-size:13.5px;line-height:1.55;color:${ink}">${statusLine(tier, coldLeads?.count || 0)}</p>
  </div>

  <div style="padding:30px 36px 0">
    ${sectionLabel('Last Week')}
    ${statRow([
      { label: 'Leads', val: Number(week.leads_created) },
      { label: 'Cases', val: Number(week.cases_created || 0) },
      { label: 'Contacted', val: Number(week.contacted) },
      { label: 'Proposals', val: Number(week.proposals) },
      { label: 'Wins', val: Number(week.wins), color: Number(week.wins) > 0 ? BRAND.success : undefined },
    ])}
  </div>

  <div style="padding:30px 36px 0">${coldSection}</div>

  <div style="margin:30px 36px 0;padding:22px 24px;background:#fff;border:1px solid ${hairline};border-radius:18px">
    <p style="margin:0 0 10px;font-family:${FONT_DATA};font-size:10px;font-weight:500;letter-spacing:.09em;text-transform:uppercase;color:${t.color}">Your 1% This Week</p>
    <p style="margin:0 0 13px;font-size:13px;line-height:1.55;color:${ink}">${pushHeadline(tier)}</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      ${suggestions.map((s) => `
      <tr>
        <td width="16" valign="top" style="padding:6px 0">
          <span style="display:inline-block;width:5px;height:5px;border-radius:50%;background-color:${t.color};font-size:0;line-height:0">&nbsp;</span>
        </td>
        <td valign="top" style="padding:6px 0">
          <p style="margin:0;font-size:13px;line-height:1.5;color:#33484f">${s}</p>
        </td>
      </tr>`).join('')}
    </table>
  </div>

  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:32px 0 0">
    <tr><td style="padding:0 36px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${gold};background-image:linear-gradient(135deg,${teal},${gold});border-radius:19px">
        <tr><td style="padding:2px">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${BRAND.tealMist};background-image:linear-gradient(160deg,${BRAND.tealMist},${BRAND.blueMist});border-radius:17px">
            <tr><td style="padding:22px 24px">
              <p style="margin:0 0 3px;font-family:${FONT_DATA};font-size:10px;font-weight:500;letter-spacing:.09em;text-transform:uppercase;color:${gold}">Sales Value &nbsp;·&nbsp; YTD Booked Cases</p>
              <p style="margin:0;font-family:${FONT_DATA};font-size:30px;font-weight:500;color:${teal};letter-spacing:-.01em">$${Number(sales.total).toLocaleString()}</p>
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:15px;padding-top:15px;border-top:1px solid rgba(32,114,144,.16)"><tr>
                <td style="padding-right:26px"><p style="margin:0;font-family:${FONT_DATA};font-size:9.5px;color:${deep};text-transform:uppercase;letter-spacing:.08em">Billed</p><p style="margin:3px 0 0;font-family:${FONT_DATA};font-size:14px;font-weight:500;color:${ink}">$${Number(sales.billed).toLocaleString()}</p></td>
                <td style="padding-right:26px"><p style="margin:0;font-family:${FONT_DATA};font-size:9.5px;color:${deep};text-transform:uppercase;letter-spacing:.08em">WIP</p><p style="margin:3px 0 0;font-family:${FONT_DATA};font-size:14px;font-weight:500;color:${ink}">$${Number(sales.wip).toLocaleString()}</p></td>
                <td><p style="margin:0;font-family:${FONT_DATA};font-size:9.5px;color:${deep};text-transform:uppercase;letter-spacing:.08em">Cases</p><p style="margin:3px 0 0;font-family:${FONT_DATA};font-size:14px;font-weight:500;color:${ink}">${Number(sales.case_count)}</p></td>
              </tr></table>
            </td></tr>
          </table>
        </td></tr>
      </table>
    </td></tr>
  </table>

  <div style="padding:30px 36px 0">
    ${sectionLabel(`Last Month — ${lastMonthLabel}`)}
    ${statRow([
      { label: 'Leads', val: mTotal },
      { label: 'Wins', val: mWon, color: mWon > 0 ? BRAND.success : undefined },
      { label: 'Revenue', val: '$' + Number(month.revenue).toLocaleString() },
      { label: 'Conversion', val: convo === null ? '—' : convo + '%', color: convo !== null && convo >= 50 ? BRAND.success : undefined },
    ])}
  </div>

  <div style="margin:32px 36px 0;padding-top:20px;border-top:1px solid ${hairline}">
    <p style="margin:0 0 14px;font-family:${FONT_DATA};font-size:9.5px;font-weight:500;letter-spacing:.09em;text-transform:uppercase;color:#a9c1c6">All-Time</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td width="25%" style="text-align:left"><p style="margin:0;font-family:${FONT_DATA};font-size:14px;font-weight:500;color:${slate}">${Number(allTime.active_leads)}</p><p style="margin:3px 0 0;font-family:${FONT_DATA};font-size:8.5px;color:#a9c1c6;text-transform:uppercase;letter-spacing:.06em">Active</p></td>
      <td width="25%" style="text-align:left"><p style="margin:0;font-family:${FONT_DATA};font-size:14px;font-weight:500;color:${slate}">${Number(allTime.total_leads)}</p><p style="margin:3px 0 0;font-family:${FONT_DATA};font-size:8.5px;color:#a9c1c6;text-transform:uppercase;letter-spacing:.06em">Total Leads</p></td>
      <td width="25%" style="text-align:left"><p style="margin:0;font-family:${FONT_DATA};font-size:14px;font-weight:500;color:${slate}">${Number(allTime.total_wins)}</p><p style="margin:3px 0 0;font-family:${FONT_DATA};font-size:8.5px;color:#a9c1c6;text-transform:uppercase;letter-spacing:.06em">Won</p></td>
      <td width="25%" style="text-align:left"><p style="margin:0;font-family:${FONT_DATA};font-size:14px;font-weight:500;color:${slate}">$${Number(allTime.total_revenue).toLocaleString()}</p><p style="margin:3px 0 0;font-family:${FONT_DATA};font-size:8.5px;color:#a9c1c6;text-transform:uppercase;letter-spacing:.06em">Revenue</p></td>
    </tr></table>
  </div>

  <div style="margin:36px 36px 0;padding-top:26px;border-top:1px solid ${hairline}">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
      <td bgcolor="${teal}" style="background-color:${teal};background-image:linear-gradient(135deg,${teal},${deep});border-radius:12px">
        <a href="${primaryFrontendUrl()}/reports" style="display:inline-block;padding:12px 26px;color:#fff;text-decoration:none;font-weight:600;font-size:13.5px;font-family:${FONT_BODY}">Open My Reports →</a>
      </td>
    </tr></table>
  </div>

  <div style="margin-top:36px;background:${BRAND.tealMist};padding:18px 36px;font-size:11.5px;color:${slate};border-top:1px solid ${hairline}">
    Aim Dental Laboratory CRM &nbsp;·&nbsp; Weekly report for ${repName}
  </div>
</div>
</body></html>`
}

// Sales Rep Daily Report — replaces the old automated, leadership-cc'd
// Weekly Rep Report send (see
// docs/superpowers/specs/2026-09-15-sales-rep-daily-and-leadership-report-design.md).
// repReportEmail (above) stays in use for the unrelated rep self-summary
// feature (GET/POST /api/reports/my-summary*) — this is a new, simpler
// template on purpose: a daily operational checklist (who submitted a
// case today, who didn't, weekly new-doctor goal progress), not a
// performance narrative with tiers/coaching suggestions.
// The short encouraging note under the goal bars in the Sales Rep Daily
// Report (user request, 2026-09-26). Every line is true to the rep's real
// numbers and only ever positive: no shaming, no invented deadlines. It
// leans on well-known motivation effects: showing the head start they
// already have (endowed progress), how close the finish line is (people
// speed up near a goal), and one concrete next win that visibly moves the
// bar. Two wordings per stage, picked by day of month, so it doesn't read
// the same every morning. Returns '' when there are no goals to talk about.
function repCoachMessage({ firstName, salesGoal, doctorsGoal, daysLeft = 0, dayOfMonth = 1 }) {
  if (!salesGoal && !doctorsGoal) return ''
  const pick = (variants) => variants[dayOfMonth % variants.length]
  const whole = (n) => '$' + Math.round(Number(n)).toLocaleString('en-US')
  const name = firstName

  const salesCur = salesGoal ? Number(salesGoal.current_value) : 0
  const salesTarget = salesGoal ? Number(salesGoal.target) : 0
  const salesPct = salesGoal ? (salesGoal.progress_pct || 0) : 0
  const salesLeft = Math.max(salesTarget - salesCur, 0)
  const docCur = doctorsGoal ? Number(doctorsGoal.current_value) : 0
  const docTarget = doctorsGoal ? Number(doctorsGoal.target) : 0
  const docPct = doctorsGoal ? (doctorsGoal.progress_pct || 0) : 0
  const docLeft = Math.max(docTarget - docCur, 0)

  const salesDone = !!salesGoal && salesLeft === 0
  const docsDone = !!doctorsGoal && docLeft === 0
  const daysText = daysLeft > 0 ? ` with ${daysLeft} business day${daysLeft === 1 ? '' : 's'} left` : ''

  if ((salesDone || !salesGoal) && (docsDone || !doctorsGoal)) {
    return `You've hit ${salesGoal && doctorsGoal ? 'both goals' : 'your goal'} this month, ${name}. Everything from here is bonus. Keep the momentum going!`
  }
  if (doctorsGoal && docLeft > 0 && docLeft <= 2) {
    return pick([
      `You're just ${docLeft} new doctor${docLeft === 1 ? '' : 's'} away from your monthly goal, ${name}. The finish line is close, and one great conversation could get you there.`,
      `${docLeft} more new doctor${docLeft === 1 ? '' : 's'} and you've hit your monthly doctors goal, ${name}. You're closer than you think.`,
    ])
  }
  if (salesGoal && salesPct >= 75) {
    return pick([
      `Home stretch, ${name}! You're ${salesPct}% of the way to your sales goal with ${whole(salesLeft)} to go${daysText}. Finish strong.`,
      `${salesPct}% of the way there, ${name}. The last stretch is where great months are made, and you're in it.`,
    ])
  }
  if ((salesGoal && salesPct >= 50) || (doctorsGoal && docPct >= 50)) {
    return pick([
      `You're past the halfway mark on ${salesPct >= 50 ? 'your sales goal' : 'your new-doctors goal'}, ${name}. That's real momentum. Keep it rolling.`,
      `More than halfway there on ${salesPct >= 50 ? 'sales' : 'new doctors'}, ${name}. The hardest part is behind you.`,
    ])
  }
  if (salesCur > 0 || docCur > 0) {
    const board = [salesGoal && salesCur > 0 ? `${whole(salesCur)} in sales` : '', doctorsGoal && docCur > 0 ? `${docCur} new doctor${docCur === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ')
    const next = doctorsGoal && docLeft > 0
      ? `One more new doctor takes you to ${docCur + 1} of ${docTarget}.`
      : 'Your next case moves the bar again.'
    return pick([
      `You already have ${board} on the board this month, ${name}. That's a real head start. ${next}`,
      `${name}, ${board} is already in the books this month. Every win from here builds on it. ${next}`,
    ])
  }
  return `Everyone's bars start at zero, ${name}. Your first win of the month is the hardest and the most powerful, because it gets you on the board. Today is a great day to make it happen.`
}

// Temporary: send the very first Daily Sales Report design (added
// 2026-09-16, commit eee71ec) through the end of September, per explicit
// user request 2026-09-29 — "we just need to send it to the in that
// format but we will change it to the new one we created starting
// October." dateStr (the report's own business date, not wall-clock
// "now") decides which version renders, so a report for a September date
// always looks classic even if actually sent in October, and vice
// versa. Delete this dispatcher (and salesRepDailyReportEmailClassic)
// once October reports are the only ones that matter.
function salesRepDailyReportEmail(params) {
  return params.dateStr && params.dateStr < '2026-10-01'
    ? salesRepDailyReportEmailClassic(params)
    : salesRepDailyReportEmailRedesigned(params)
}

// The exact original design (Sep 16 - Sep 29 2026): a single self-
// contained document (not emailShell), a plain 3-stat row, one flat box
// per goal (no glass/glow), a flat doctor list with a binary red/green
// pill, no coaching note, no motivational quote, no CTA button. Field
// names/labels are adapted from the original's "submitted_today"/single
// weekly goal to this app's real current data (submitted_this_week,
// separate monthly sales + doctors goals) since those aren't optional -
// the original fields no longer exist. escapeHtml is applied throughout
// even though the original had none, since that gap was a real,
// deliberately-fixed XSS risk (see "doctor and rep names are
// HTML-escaped" test) - not something worth reintroducing for nostalgia.
function salesRepDailyReportEmailClassic({ repName, dateLabel, doctors, totalCount, submittedCount, notSubmittedCount, test, salesGoal, doctorsGoal }) {
  const { ink, slate, teal, deep, success } = BRAND
  const hairline = '#dcebe9'
  const danger = '#b91c1c'
  const fmtMoney = (n) => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

  const statRow = (cells) => `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr>
        ${cells.map((c) => `
        <td width="${Math.floor(100 / cells.length)}%" style="text-align:center;padding:0 6px">
          <p style="margin:0;font-family:${FONT_DATA};font-size:21px;font-weight:500;color:${c.color || ink};letter-spacing:-.01em">${c.val}</p>
          <p style="margin:6px 0 0;font-family:${FONT_DATA};font-size:9.5px;color:${slate};text-transform:uppercase;letter-spacing:.08em">${c.label}</p>
        </td>`).join('')}
      </tr>
    </table>`

  const sectionLabel = (text) => `<p style="margin:0 0 14px;font-family:${FONT_DATA};font-size:10px;font-weight:500;letter-spacing:.09em;text-transform:uppercase;color:${slate}">${text}</p>`

  const goalBox = (label, current, target, valueText) => {
    const pct = Number(target) > 0 ? Math.min(Math.round((Number(current) / Number(target)) * 100), 100) : 0
    return `
  <div style="margin:20px 36px 0;padding:20px 22px;background:${BRAND.tealMist};border-radius:16px">
    ${sectionLabel(label)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td><p style="margin:0;font-family:${FONT_DATA};font-size:22px;font-weight:500;color:${ink}">${valueText} <span style="font-size:14px;color:${slate}">of ${target}</span></p></td>
      <td style="text-align:right"><p style="margin:0;font-family:${FONT_DATA};font-size:13px;color:${teal}">${pct}%</p></td>
    </tr></table>
    <div style="margin-top:10px;height:6px;background:#fff;border-radius:999px;overflow:hidden">
      <div style="width:${pct}%;height:100%;background:${teal}"></div>
    </div>
  </div>`
  }
  const salesBox = salesGoal ? goalBox('Monthly Goal — Sales', salesGoal.current_value, fmtMoney(salesGoal.target).replace('.00', ''), fmtMoney(salesGoal.current_value)) : ''
  const doctorsBox = doctorsGoal ? goalBox('Monthly Goal — New Doctors', doctorsGoal.current_value, doctorsGoal.target, String(doctorsGoal.current_value)) : ''

  const doctorRows = doctors.map((d, i) => `
    <tr>
      <td style="padding:11px 0;${i > 0 ? `border-top:1px solid ${hairline}` : ''}">
        <p style="margin:0;font-size:13.5px;font-weight:600;color:${ink}">${escapeHtml(d.doctor_name)}</p>
        ${d.clinic_name ? `<p style="margin:2px 0 0;font-size:12px;color:${slate}">${escapeHtml(d.clinic_name)}</p>` : ''}
      </td>
      <td style="padding:11px 0;${i > 0 ? `border-top:1px solid ${hairline}` : ''}text-align:right;white-space:nowrap">
        ${d.submitted_this_week
          ? `<span style="font-family:${FONT_DATA};font-size:11px;font-weight:500;color:${success};background:#ecfdf5;border-radius:999px;padding:4px 10px">&#9650; Submitted</span>`
          : `<span style="font-family:${FONT_DATA};font-size:11px;font-weight:500;color:${danger};background:#fef2f2;border-radius:999px;padding:4px 10px">&#9660; Not submitted</span>`}
      </td>
    </tr>`).join('')

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@600;700&family=DM+Sans:wght@400;500;600;700&family=DM+Mono:wght@400;500&display=swap" rel="stylesheet">
</head>
<body style="margin:0;padding:0;background-color:${BRAND.deep};background-image:linear-gradient(160deg,${BRAND.skyBlue} 0%,${BRAND.deep} 100%);font-family:${FONT_BODY}">
<div style="max-width:600px;margin:40px auto;background:#fff;border-radius:24px;overflow:hidden;box-shadow:0 6px 28px rgba(32,114,144,.16)">

  ${test ? `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
    <tr>
      <td bgcolor="#fbbf24" style="background-color:#fbbf24;padding:10px 20px;text-align:center">
        <p style="margin:0;font-family:${FONT_DATA};font-size:11.5px;font-weight:500;letter-spacing:.08em;text-transform:uppercase;color:#78350f">Test send — not a real daily report</p>
      </td>
    </tr>
  </table>
  ` : ''}

  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
    <tr>
      <td bgcolor="${teal}" style="background-color:${teal};background-image:linear-gradient(135deg,${teal},${deep});padding:34px 36px 28px">
        <h1 style="color:#fff;margin:0;font-family:${FONT_DISPLAY};font-size:28px;font-weight:700;letter-spacing:-.01em">Daily Sales Report</h1>
        <p style="color:rgba(255,255,255,.72);margin:12px 0 0;font-size:13px">${escapeHtml(repName)} &nbsp;·&nbsp; ${dateLabel}</p>
      </td>
    </tr>
  </table>

  <div style="padding:30px 36px 0">
    ${statRow([
      { label: 'Doctors Assigned', val: totalCount },
      { label: 'Submitted This Week', val: submittedCount, color: submittedCount > 0 ? success : undefined },
      { label: 'Not Submitted', val: notSubmittedCount, color: notSubmittedCount > 0 ? danger : undefined },
    ])}
  </div>

  ${salesBox}
  ${doctorsBox}

  <div style="padding:30px 36px 36px">
    ${sectionLabel('Your Doctors')}
    ${doctors.length === 0
      ? `<p style="margin:0;font-size:13px;color:${slate}">No doctors assigned yet.</p>`
      : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${doctorRows}</table>`}
  </div>

  <div style="background:${BRAND.tealMist};padding:18px 36px;font-size:11.5px;color:${slate};border-top:1px solid ${hairline}">
    Aim Dental Laboratory CRM &nbsp;·&nbsp; Daily report for ${escapeHtml(repName)}
  </div>
</div>
</body></html>`
}

function salesRepDailyReportEmailRedesigned({ repName, dateLabel, doctors, totalCount, submittedCount, notSubmittedCount, test, salesGoal, doctorsGoal, daysLeft, barsGifUrl, dailyStats, dailyNote = 'Booked and Billed reflect only doctors currently assigned to you in the CRM.' }) {
  const { ink, slate, teal, deep, success } = BRAND
  const danger = '#b91c1c'
  const hairline = '#dcebe9'
  const firstName = String(repName).split(' ')[0]
  // Quote picked by day-of-month, same pattern already used for this
  // codebase's other daily-cadence email (noActionLeadEmail below) — tone
  // varies day to day without needing per-rep state.
  const quote = PUSH_QUOTES[new Date().getDate() % PUSH_QUOTES.length]
  const fmtMoney = (n) => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

  // Matches the Leadership Dashboard (user request, 2026-09-26): the page
  // frame comes from the dashboard's own emailShell (teal header band, pale
  // teal card, footer), and the panels use the dashboard's glass treatment:
  // translucent white with a soft white edge and a gentle teal shadow. Mail
  // apps have no real backdrop blur, so a solid white background-color
  // precedes the translucent one as the fallback.
  const glass = 'background-color:#ffffff;background-color:rgba(255,255,255,.55);border:1px solid #e3f1f1;border:1px solid rgba(255,255,255,.75);box-shadow:0 8px 24px rgba(32,114,144,.12)'
  const sectionLabel = (text) => `<p style="margin:0 0 12px;font-family:${FONT_DATA};font-size:11px;font-weight:500;letter-spacing:.09em;text-transform:uppercase;color:${slate}">${text}</p>`

  // A bar with any progress always shows at least a small sliver, so 0.4%
  // isn't rendered as an empty track. Every number is also text.
  const meter = ({ label, valueText, ofText, pct, hasProgress, footText }) => {
    const shown = Math.min(Math.max(pct, 0), 100)
    const fillPct = shown > 0 ? Math.max(shown, 3) : hasProgress ? 3 : 0
    const fill = shown >= 100 ? success : teal
    return `
    <div style="padding:22px 36px 0">
      <div style="${glass};border-radius:16px;padding:18px 20px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td style="font-family:${FONT_DATA};font-size:11px;font-weight:500;letter-spacing:.09em;text-transform:uppercase;color:${slate}">${label}</td>
            <td align="right" style="font-family:${FONT_DATA};font-size:14px;font-weight:500;color:${shown >= 100 ? success : deep}">${shown}%</td>
          </tr>
        </table>
        <p style="margin:8px 0 0;font-family:${FONT_DATA};font-size:26px;line-height:1.15;font-weight:500;color:${ink};letter-spacing:-.02em">${valueText}<span style="font-family:${FONT_BODY};font-size:14px;font-weight:400;letter-spacing:0;color:${slate}"> ${ofText}</span></p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:12px;border-collapse:separate">
          <tr>
            ${fillPct > 0 ? `<td width="${fillPct}%" height="8" bgcolor="${fill}" style="background-color:${fill};height:8px;line-height:8px;font-size:1px;border-radius:4px">&nbsp;</td>` : ''}
            ${fillPct < 100 ? `<td width="${100 - fillPct}%" height="8" bgcolor="#eef2f1" style="background-color:#eef2f1;height:8px;line-height:8px;font-size:1px;border-radius:4px">&nbsp;</td>` : ''}
          </tr>
        </table>
        <p style="margin:10px 0 0;font-size:13px;line-height:1.5;color:${slate}">${footText}</p>
      </div>
    </div>`
  }

  const daysLeftText = daysLeft > 0 ? ` &nbsp;·&nbsp; ${daysLeft} business day${daysLeft === 1 ? '' : 's'} left this month` : ''
  const salesMeter = salesGoal ? meter({
    label: 'Monthly Sales',
    valueText: fmtMoney(salesGoal.current_value),
    ofText: `of ${fmtMoney(salesGoal.target).replace('.00', '')} goal`,
    pct: salesGoal.progress_pct || 0,
    hasProgress: Number(salesGoal.current_value) > 0,
    footText: Number(salesGoal.current_value) >= Number(salesGoal.target)
      ? `Goal reached. Amazing work, ${escapeHtml(firstName)}!`
      : `${fmtMoney(Number(salesGoal.target) - Number(salesGoal.current_value))} to go${daysLeftText}`,
  }) : ''

  const doctorsMeter = doctorsGoal ? meter({
    label: 'New Doctors This Month',
    valueText: String(doctorsGoal.current_value),
    ofText: `of ${doctorsGoal.target} doctors`,
    pct: doctorsGoal.progress_pct || 0,
    hasProgress: Number(doctorsGoal.current_value) > 0,
    footText: Number(doctorsGoal.current_value) >= Number(doctorsGoal.target)
      ? `Goal reached. Fantastic, ${escapeHtml(firstName)}!`
      : `${Number(doctorsGoal.target) - Number(doctorsGoal.current_value)} to go. Every new doctor counts.`,
  }) : ''

  // The animated bars (user request, 2026-09-28: count up together, hold
  // 15s) replace BOTH static meters with one image when a GIF was
  // actually rendered and uploaded this run (goalBarGifRenderer.js,
  // best-effort — returns null on any failure). barsGifUrl is null far
  // more often than it should be until that pipeline is proven reliable
  // in production, so the static bars below are not dead code — they are
  // the real fallback path, not just a placeholder.
  const barsBlock = barsGifUrl
    ? `<div style="padding:22px 36px 0"><img src="${escapeHtml(barsGifUrl)}" width="100%" alt="Progress toward this month's goals" style="display:block;width:100%;height:auto;border-radius:16px"></div>`
    : `${salesMeter}${doctorsMeter}`

  // Today's real figures (user request, 2026-09-30) - separate from the
  // monthly running totals the bars above show. A card reads "—" rather
  // than a fabricated $0 when its source didn't come through for the day
  // (dailyStats' fields are null on any failure, see
  // computeRepDailyEvidentStats/countNewDoctorsOnDate in
  // salesRepDailyReport.js).
  const dailyCard = (label, value, sub) => `
    <td width="33.33%" valign="top" style="padding:0 5px">
      <div style="${glass};border-radius:14px;padding:16px 10px;text-align:center">
        <p style="margin:0 0 8px;font-family:${FONT_DATA};font-size:9px;font-weight:500;letter-spacing:.06em;text-transform:uppercase;color:${slate}">${label}</p>
        <p style="margin:0;font-family:${FONT_DATA};font-size:19px;font-weight:500;color:${ink};letter-spacing:-.01em">${value === null || value === undefined ? '—' : value}</p>
        ${sub ? `<p style="margin:8px 0 0;font-family:${FONT_DATA};font-size:11px;color:${sub.color || slate};font-weight:${sub.color ? 600 : 400};line-height:1.3">${sub.text}</p>` : ''}
      </div>
    </td>`
  const money = (v) => (v === null || v === undefined ? null : fmtMoney(v))
  const caseCountSub = (count, verb) =>
    count === null || count === undefined ? null : { text: `${count} case${count === 1 ? '' : 's'} ${verb}` }
  // Short "N/target this week" pace instead of a full sentence, so this
  // card's subtext stays one line like the other two cards' (user
  // request, 2026-09-30 — the old "X doctors left to reach target weekly
  // goal" wording wrapped to 2-3 lines and made this square taller than
  // its neighbors). Red under half the weekly target, green at or above.
  const weeklyDoctorsSub = (thisWeek, target) => {
    if (thisWeek === null || thisWeek === undefined || !target) return null
    const color = thisWeek / target < 0.5 ? danger : success
    return { text: `${thisWeek}/${target} this week`, color }
  }
  const dailyCardsBlock = dailyStats ? `
  <div style="padding:22px 36px 0">
    ${sectionLabel('Today')}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr>
        ${dailyCard('Daily Booked', money(dailyStats.dailyBookedValue), caseCountSub(dailyStats.dailyBookedCount, 'booked'))}
        ${dailyCard('Daily Billed', money(dailyStats.dailyBilledValue), caseCountSub(dailyStats.dailyBilledCount, 'billed'))}
        ${dailyCard('New Doctors Today', dailyStats.dailyNewDoctors, weeklyDoctorsSub(dailyStats.doctorsThisWeek, dailyStats.weeklyDoctorsTarget))}
      </tr>
    </table>
    <p style="margin:8px 0 0;font-family:${FONT_DATA};font-size:11px;color:${slate}">${escapeHtml(dailyNote)}</p>
  </div>` : ''

  // "Reach out" (blue) for Prospects who've never sent a first case, and
  // "Follow up" (amber) for Active doctors with real case history who
  // just didn't submit this particular week — swapped from an earlier
  // version that had these backwards (user correction, 2026-09-30): with
  // dozens of doctors on a list, a wall of red reads as blame, so neither
  // pill is red, but "Reach out" vs "Follow up" now matches which bucket
  // actually needs a first conversation vs a check-in.
  const statusPill = (submittedToday, firstCasePending, dormant) => submittedToday
    ? `<span style="display:inline-block;padding:4px 11px;border-radius:999px;background-color:#ecfdf5;border:1px solid #a7f3d0;font-family:${FONT_DATA};font-size:11px;font-weight:500;color:${success};text-transform:uppercase;letter-spacing:.04em;white-space:nowrap">Submitted</span>`
    : firstCasePending
      ? `<span style="display:inline-block;padding:4px 11px;border-radius:999px;background-color:#eaf3f7;border:1px solid #a9cfe3;font-family:${FONT_DATA};font-size:11px;font-weight:500;color:${deep};text-transform:uppercase;letter-spacing:.04em;white-space:nowrap">Reach out</span>`
      : dormant
        ? `<span style="display:inline-block;padding:4px 11px;border-radius:999px;background-color:#f3f1ef;border:1px solid #d9d3cc;font-family:${FONT_DATA};font-size:11px;font-weight:500;color:#6b5f52;text-transform:uppercase;letter-spacing:.04em;white-space:nowrap">Dormant</span>`
        : `<span style="display:inline-block;padding:4px 11px;border-radius:999px;background-color:#fefaf1;border:1px solid #fde68a;font-family:${FONT_DATA};font-size:11px;font-weight:500;color:#92400e;text-transform:uppercase;letter-spacing:.04em;white-space:nowrap">Follow up</span>`

  // Four sections (user request, 2026-09-29, replacing one combined
  // "reach out" list that mixed active clients, prospects and dormant
  // clients together): doctors who sent a case this week, then Active
  // doctors not submitted this week (low priority — a client with recent
  // history, just not this particular week), Prospects (never submitted
  // a first case), and Dormant clients (no case in DORMANT_DAYS+ —
  // salesRepDailyReport.js's computeDailyDoctorStatus). Each section is
  // capped independently so one large bucket (usually Prospects) can't
  // crowd the others out of the email. Only Prospects rotates by day of
  // the month, carried over from the original single-list design's
  // reasoning: it's typically the largest bucket, so the rep sees a
  // different slice across the week instead of the same alphabetical ten
  // every morning; Active and Dormant are usually small enough that a
  // stable alphabetical order is more useful (easy to scan day to day).
  const byName = (a, b) => String(a.doctor_name).localeCompare(String(b.doctor_name))
  const submitted = doctors.filter((d) => d.submitted_this_week).sort(byName)
  const notSubmitted = doctors.filter((d) => !d.submitted_this_week)
  const prospects = notSubmitted.filter((d) => d.first_case_pending).sort(byName)
  const dormantList = notSubmitted.filter((d) => !d.first_case_pending && d.dormant).sort(byName)
  const active = notSubmitted.filter((d) => !d.first_case_pending && !d.dormant).sort(byName)

  const MAX_PER_SECTION = 10
  const capSection = (list, { rotateDaily = false } = {}) => {
    if (list.length === 0) return { shown: [], total: 0 }
    const offset = rotateDaily ? (new Date().getDate() * 5) % list.length : 0
    const ordered = offset > 0 ? [...list.slice(offset), ...list.slice(0, offset)] : list
    return { shown: ordered.slice(0, MAX_PER_SECTION), total: list.length }
  }
  const activeSection = capSection(active)
  const prospectsSection = capSection(prospects, { rotateDaily: true })
  const dormantSection = capSection(dormantList)

  const doctorRow = (d, i) => `
    <tr>
      <td style="padding:10px 0;${i === 0 ? '' : `border-top:1px solid ${hairline}`}">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
          <td valign="middle">
            <p style="margin:0;font-size:14.5px;font-weight:600;color:${ink}">${escapeHtml(d.doctor_name)}</p>
            ${d.clinic_name ? `<p style="margin:2px 0 0;font-size:13px;color:${slate}">${escapeHtml(d.clinic_name)}</p>` : ''}
          </td>
          <td width="1%" valign="middle" align="right" style="padding-left:12px">${statusPill(d.submitted_this_week, d.first_case_pending, d.dormant)}</td>
        </tr></table>
      </td>
    </tr>`

  const doctorPanel = (title, list, footer = '') => `
    <div style="padding:22px 36px 0">
      <div style="${glass};border-radius:16px;padding:18px 20px 16px">
        ${sectionLabel(title)}
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${list.map(doctorRow).join('')}</table>
        ${footer}
      </div>
    </div>`

  const sectionFooter = ({ shown, total }) => shown.length < total
    ? `<p style="margin:12px 0 0;font-size:13px;line-height:1.5;color:${slate}">Showing ${shown.length} of ${total}. You can see the rest of your list in the CRM.</p>`
    : ''
  const submittedPanel = submitted.length > 0
    ? doctorPanel(`Sent a case this week (${submitted.length})`, submitted)
    : ''
  const activePanel = activeSection.total > 0
    ? doctorPanel(`Active doctors not submitted this week (${activeSection.total})`, activeSection.shown, sectionFooter(activeSection))
    : ''
  const prospectsPanel = prospectsSection.total > 0
    ? doctorPanel(`Prospects (${prospectsSection.total})`, prospectsSection.shown, sectionFooter(prospectsSection))
    : ''
  const dormantPanel = dormantSection.total > 0
    ? doctorPanel(`Dormant clients (${dormantSection.total})`, dormantSection.shown, sectionFooter(dormantSection))
    : ''
  const doctorsSection = doctors.length > 0 ? `${submittedPanel}${activePanel}${prospectsPanel}${dormantPanel}` : `
    <div style="padding:22px 36px 0">
      <div style="${glass};border-radius:16px;padding:18px 20px">
        ${sectionLabel('Your doctors')}
        <p style="margin:0;font-size:14px;color:${slate}">No doctors assigned yet.</p>
      </div>
    </div>`

  // One friendly, concrete action for today, grounded in real data.
  const focusBox = totalCount === 0 ? '' : notSubmittedCount > 0
    ? `<div style="padding:22px 36px 0">
         <div style="padding:16px 19px;background:#fefaf1;border:1px solid #fde68a;border-left:3px solid #b45309;border-radius:4px 12px 12px 4px">
           <p style="margin:0 0 6px;font-size:14.5px;line-height:1.55;color:${ink}">${notSubmittedCount > 5
             ? `<b>Your 1% today:</b> pick 3 doctors from your list and reach out about a case. Small steps add up.`
             : `<b>Your 1% today:</b> check in with ${notSubmittedCount} doctor${notSubmittedCount === 1 ? '' : 's'} who ${notSubmittedCount === 1 ? "hasn't" : "haven't"} sent a case this week.`}</p>
           <p style="margin:0;font-size:13px;line-height:1.5;color:${slate}">A quick call or message is often all it takes.</p>
         </div>
       </div>`
    : `<div style="padding:22px 36px 0">
         <div style="padding:16px 19px;background:#ecfdf5;border:1px solid #a7f3d0;border-left:3px solid ${success};border-radius:4px 12px 12px 4px">
           <p style="margin:0 0 6px;font-size:14.5px;line-height:1.55;color:${ink}"><b>All caught up, ${escapeHtml(firstName)}.</b> Every doctor has sent a case this week.</p>
           <p style="margin:0;font-size:13px;line-height:1.5;color:${slate}">Your 1% today: reach out to a new doctor.</p>
         </div>
       </div>`

  const coachText = repCoachMessage({ firstName, salesGoal, doctorsGoal, daysLeft, dayOfMonth: new Date().getDate() })
  const coachBox = coachText ? `
    <div style="padding:22px 36px 0">
      <div style="${glass};border-radius:16px;padding:18px 20px">
        <p style="margin:0 0 10px;font-family:${FONT_DISPLAY};font-size:20px;font-weight:700;color:${ink}">Keep going</p>
        <p style="margin:0;font-size:15.5px;line-height:1.6;color:${ink}">${escapeHtml(coachText)}</p>
      </div>
    </div>` : ''

  const quoteBox = `
  <div style="padding:22px 36px 0">
    <p style="margin:0;font-family:${FONT_DISPLAY};font-size:22px;line-height:1.3;font-style:italic;font-weight:600;color:${ink}">"${quote}"</p>
  </div>`

  const preheader = salesGoal
    ? `${firstName}, you're ${salesGoal.progress_pct || 0}% of the way to your monthly sales goal. Here's your day.`
    : `${firstName}, here's your Daily Sales Report.`

  // Order (user request, 2026-09-29): greeting (header, below) -> progress
  // bars -> Keep going -> daily motivation quote -> Your 1% today ->
  // doctor sections (submitted -> active -> prospects -> dormant, already
  // doctorsSection's own internal order). True one-by-one fade-in isn't
  // reliable inside an email (no JS, inconsistent/no CSS animation
  // support in most clients, same reasoning as the goal-bar GIF
  // elsewhere) - the /progress page gets the real animated version of
  // this instead; this email keeps this same section order but static.
  const body = `
  <div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden">${escapeHtml(preheader)}</div>
  ${test ? `<div style="background:#fbbf24;padding:10px 20px;text-align:center"><p style="margin:0;font-family:${FONT_DATA};font-size:12px;font-weight:500;letter-spacing:.08em;text-transform:uppercase;color:#78350f">Test send — not a real daily report</p></div>` : ''}
  ${dailyCardsBlock}
  ${barsBlock}
  ${coachBox}
  ${quoteBox}
  ${focusBox}
  ${doctorsSection}
  <div style="padding:26px 36px 0">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
      <td bgcolor="${teal}" style="background-color:${teal};background-image:linear-gradient(135deg,${teal},${deep});border-radius:12px">
        <a href="${primaryFrontendUrl()}/clients" target="_blank" style="display:inline-block;padding:14px 28px;color:#ffffff;background-color:${deep};text-decoration:none;font-weight:600;font-size:14.5px;font-family:${FONT_BODY};border-radius:12px">View my doctors</a>
      </td>
    </tr></table>
  </div>`

  return emailShell('Daily Sales Report', `${escapeHtml(repName)} &nbsp;·&nbsp; ${dateLabel}`, body, 'Daily Sales Report')
}

// Weekly Unassigned Leads Report — sent every Monday to leadership (not
// reps), listing leads that came in over the past 7 days and are still
// sitting with no owner. Reuses repReportEmail's brand chrome (gradient
// header, blue page wash, table-based layout for Gmail/Outlook safety) so
// it reads as the same family of CRM report, but the body is a plain data
// table rather than a personalized narrative — this is an ops list, not a
// performance summary, so no quote/motivational framing here.
function unassignedLeadsReportEmail({ leads, weekLabel, test }) {
  const { ink, slate, teal, deep, gold } = BRAND
  const hairline = '#dcebe9'
  const goldHairline = 'rgba(217,164,65,.28)'
  const count = leads.length
  const empty = count === 0
  const totalValue = leads.reduce((sum, l) => sum + (Number(l.estimated_value) || 0), 0)

  // A thin gold diamond in place of a bullet/icon — the one recurring
  // ornament used everywhere something needs to read as considered rather
  // than templated (eyebrow labels, the section rule). No emoji, no stock
  // icon glyphs — a single quiet mark repeated is what reads as designed.
  const diamond = `<span style="display:inline-block;width:5px;height:5px;background:${gold};transform:rotate(45deg);font-size:0;line-height:0">&nbsp;</span>`

  const brandBadge = (brand) => `<span style="display:inline-block;font-family:${FONT_DATA};font-size:9px;font-weight:500;letter-spacing:.06em;padding:2px 8px;border-radius:999px;border:1px solid ${brand === 'Aim Dental' ? 'rgba(32,114,144,.25)' : 'rgba(32,114,144,.25)'};color:${deep}">${brand === 'Aim Dental' ? 'AIM' : 'KH'}</span>`

  // Source as a quiet outlined pill, not a flat gray fill — a solid-fill
  // badge reads like a system tag; a hairline-bordered one with tracked
  // caps reads like a considered label. Still the one signal that tells
  // whoever's assigning *how* to reach out (LinkedIn wants a personal
  // note, a website form wants a fast callback).
  const sourceBadge = (source) => source
    ? `<span style="display:inline-block;font-family:${FONT_DATA};font-size:9px;font-weight:500;letter-spacing:.07em;text-transform:uppercase;padding:3px 9px;border-radius:999px;border:1px solid ${goldHairline};color:${slate}">${source}</span>`
    : ''


  const contactLine = (l) => {
    const parts = []
    if (l.email) parts.push(`<a href="mailto:${l.email}" style="color:${teal};text-decoration:none">${l.email}</a>`)
    if (l.phone) parts.push(l.phone)
    return parts.length ? parts.join(' &nbsp;·&nbsp; ') : '<span style="color:#a9c1c6;font-style:italic">No contact info on file</span>'
  }

  // Each lead reads as its own quiet card (hairline border, generous
  // padding, rounded corners) rather than a plain divided table row —
  // individually-framed items feel considered; a dense list of tr/td
  // dividers reads like a spreadsheet export.
  const rows = leads.map((l) => {
    const source = l.lead_source || l.referral_source || ''
    const value = Number(l.estimated_value) || 0
    return `
    <tr>
      <td style="padding:0 0 12px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${hairline};border-radius:14px">
          <tr>
            <td style="padding:18px 20px" valign="top">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td valign="top">
                    <p style="margin:0 0 4px;font-family:${FONT_DISPLAY};font-size:17px;font-weight:700;color:${ink}">${l.doctor_name} &nbsp;${brandBadge(l.brand)}</p>
                    <p style="margin:0 0 10px;font-size:12px;font-style:italic;color:${slate}">${l.clinic_name || 'No clinic on file'}${l.case_interest ? ` &nbsp;·&nbsp; ${l.case_interest}` : ''}${l.location ? ` &nbsp;·&nbsp; ${l.location}` : ''}</p>
                    <p style="margin:0 0 12px;font-size:12.5px;color:${ink}">${contactLine(l)}</p>
                    ${sourceBadge(source)}
                  </td>
                  <td width="104" class="em-stack em-stack-pad" valign="top" style="text-align:right">
                    ${value > 0 ? `
                    <p style="margin:0;font-family:${FONT_DATA};font-size:17px;font-weight:500;color:${gold};letter-spacing:-.01em">$${value.toLocaleString()}</p>
                    <p style="margin:2px 0 10px;font-family:${FONT_DATA};font-size:8.5px;color:#c9b489;text-transform:uppercase;letter-spacing:.08em">Potential</p>
                    ` : ''}
                    <p style="margin:0;font-family:${FONT_DATA};font-size:10px;color:${slate}">${new Date(l.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </td>
    </tr>`
  }).join('')

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@600;700&family=DM+Sans:wght@400;500;600;700&family=DM+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
  body, table, td, a { -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%; }
  img { border:0; outline:none; text-decoration:none; }
  /* Below 600px (most phones in portrait): the fixed 36px side gutters and
     two-up rows (hero count/value, each lead's info/date-value split) are
     what actually break on a ~375px viewport, not the outer 600px card —
     that already shrinks fluidly since it's max-width, not width. These
     rules only touch gutters and force the two-up rows to stack. */
  @media only screen and (max-width:600px) {
    .em-px  { padding-left:20px !important; padding-right:20px !important; }
    .em-mx  { margin-left:20px !important; margin-right:20px !important; }
    .em-stack { display:block !important; width:100% !important; text-align:left !important; }
    .em-stack-pad { padding-top:12px !important; }
    .em-h1 { font-size:25px !important; }
    .em-hero-num { font-size:31px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background-color:${BRAND.deep};background-image:linear-gradient(160deg,${BRAND.skyBlue} 0%,${BRAND.deep} 100%);font-family:${FONT_BODY}">
<div style="max-width:600px;margin:40px auto;background:#fff;border-radius:24px;overflow:hidden;box-shadow:0 6px 28px rgba(32,114,144,.16)">

  ${test ? `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
    <tr>
      <td bgcolor="#fbbf24" style="background-color:#fbbf24;padding:10px 20px;text-align:center">
        <p style="margin:0;font-family:${FONT_DATA};font-size:11.5px;font-weight:500;letter-spacing:.08em;text-transform:uppercase;color:#78350f">⚠ Test send — not a real weekly report</p>
      </td>
    </tr>
  </table>
  ` : ''}

  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
    <tr>
      <td bgcolor="${teal}" class="em-px" style="background-color:${teal};background-image:linear-gradient(135deg,${teal},${deep});padding:38px 36px 30px">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
          <td style="padding-right:8px">${diamond}</td>
          <td><p style="margin:0;font-family:${FONT_DATA};font-size:10px;font-weight:500;letter-spacing:.16em;text-transform:uppercase;color:rgba(255,255,255,.78)">Weekly Lead Intake</p></td>
        </tr></table>
        <h1 class="em-h1" style="color:#fff;margin:12px 0 0;font-family:${FONT_DISPLAY};font-size:32px;font-weight:700;letter-spacing:-.01em">Unassigned Leads</h1>
        <p style="color:rgba(255,255,255,.72);margin:9px 0 0;font-size:13px;font-style:italic;font-family:${FONT_DISPLAY}">Week of ${weekLabel}</p>
      </td>
    </tr>
  </table>

  <div class="em-mx" style="margin:34px 36px 0">
    ${empty ? `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #bfe8cf;border-radius:16px">
      <tr><td style="padding:20px 22px">
        <p style="margin:0;font-size:13.5px;line-height:1.6;color:${ink}">No unassigned leads this week — every new lead that came in already has an owner. Nice work keeping the queue clear.</p>
      </td></tr>
    </table>
    ` : `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${gold};background-image:linear-gradient(135deg,${teal},${gold});border-radius:18px">
      <tr><td style="padding:2px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${BRAND.tealMist};background-image:linear-gradient(160deg,${BRAND.tealMist},${BRAND.blueMist});border-radius:16px">
          <tr><td style="padding:24px 26px">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
              <td valign="top">
                <p style="margin:0 0 4px;font-family:${FONT_DATA};font-size:10px;font-weight:500;letter-spacing:.1em;text-transform:uppercase;color:${gold}">Sitting Unclaimed</p>
                <p class="em-hero-num" style="margin:0;font-family:${FONT_DISPLAY};font-size:38px;font-weight:700;color:${teal};letter-spacing:-.01em">${count}</p>
                <p style="margin:2px 0 0;font-size:11.5px;color:${deep}">lead${count === 1 ? '' : 's'} with no owner</p>
              </td>
              ${totalValue > 0 ? `
              <td class="em-stack em-stack-pad" valign="top" style="text-align:right">
                <p style="margin:0 0 4px;font-family:${FONT_DATA};font-size:10px;font-weight:500;letter-spacing:.1em;text-transform:uppercase;color:${gold}">Potential Value</p>
                <p style="margin:0;font-family:${FONT_DATA};font-size:26px;font-weight:500;color:${ink};letter-spacing:-.01em">$${totalValue.toLocaleString()}</p>
              </td>
              ` : ''}
            </tr></table>
          </td></tr>
        </table>
      </td></tr>
    </table>
    `}
  </div>

  ${!empty ? `
  <div class="em-mx" style="margin:22px 36px 0;padding-top:22px;border-top:1px solid ${goldHairline}">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
      <td style="padding-right:8px" valign="top">${diamond}</td>
      <td>
        <p style="margin:0 0 6px;font-family:${FONT_DATA};font-size:10px;font-weight:500;letter-spacing:.09em;text-transform:uppercase;color:${gold}">These Should Be Assigned</p>
        <p style="margin:0;font-size:13px;line-height:1.65;color:${ink}">None of these have been contacted yet — that's not a downside, it's an opening. Whoever reaches out first sets the tone, and a prospect who's never heard from the lab is still the easiest pitch there is. Assign these to the team this week and have them send a real first outreach, not just a form follow-up.</p>
      </td>
    </tr></table>
  </div>
  ` : ''}

  ${!empty ? `
  <div class="em-px" style="padding:28px 36px 0">
    <p style="margin:0 0 14px;font-family:${FONT_DATA};font-size:10px;font-weight:500;letter-spacing:.09em;text-transform:uppercase;color:${slate}">The List</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      ${rows}
    </table>
  </div>
  ` : ''}

  <div class="em-mx" style="margin:8px 36px 0;padding-top:26px;border-top:1px solid ${hairline}">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
      <td bgcolor="${teal}" style="background-color:${teal};background-image:linear-gradient(135deg,${teal},${deep});border-radius:12px">
        <a href="${primaryFrontendUrl()}/leads" style="display:inline-block;padding:13px 28px;color:#fff;text-decoration:none;font-weight:600;font-size:13.5px;letter-spacing:.01em;font-family:${FONT_BODY}">Open Leads →</a>
      </td>
    </tr></table>
  </div>

  <div class="em-px" style="margin-top:36px;background:${BRAND.tealMist};padding:20px 36px;font-size:11.5px;font-style:italic;font-family:${FONT_DISPLAY};color:${slate};border-top:1px solid ${hairline}">
    Aim Dental Laboratory CRM &nbsp;·&nbsp; Weekly Unassigned Leads Report
  </div>
</div>
</body></html>`
}

function winStreakEmail(streak) {
  return emailWrapper(`
    <h2 style="color:#111;margin:0 0 8px">🏆 Win Streak: ${streak} in a Row!</h2>
    <p style="color:#6b7280;margin:0 0 16px">Your last ${streak} resolved leads are all wins — keep the momentum going!</p>
    <p style="color:#374151;font-size:14px">Consider asking your recent wins for a referral while the relationship is warm.</p>
  `, 'View Pipeline')
}

const BACKEND_URL = process.env.RENDER_EXTERNAL_URL || 'https://aim-crm-backend.onrender.com'

// Per-brand identity for the customer-facing pickup emails below — AIM and
// Kings Highway are two separate dental labs sharing this one CRM (see
// leads.brand/cases.brand), each with their own name, color, phone, and
// logo. Keyed by the exact `brand` column value used elsewhere (leads.js,
// caseNumber.js). Falls back to Aim Dental for anything unrecognized so
// existing AIM-only call sites that don't pass a brand keep working as-is.
const PICKUP_BRANDS = {
  'Aim Dental': {
    name: 'AIM Dental Laboratory',
    color: '#06babe',
    phone: '(718) 854-3900',
    logoUrl: null,
    footer: 'AIM Dental Laboratory — 802 Myrtle Avenue, Brooklyn, NY 11206 — (718) 854-3900',
  },
  'Kings Highway': {
    name: 'Kings Highway Dental Laboratory',
    color: '#31799b',
    phone: '(718) 331-2241',
    logoUrl: `${BACKEND_URL}/brand/kh-dental-logo.png`,
    footer: 'Kings Highway Dental Laboratory — khdentallab.com',
  },
}

function pickupBrand(brand) {
  return PICKUP_BRANDS[brand] || PICKUP_BRANDS['Aim Dental']
}

// Customer-facing wrapper for pickup-status emails — distinct from
// emailWrapper() below, which is staff-facing (links back to the internal
// CRM dashboard, "automated alert" framing). This one goes to the dental
// practice that requested the pickup, so it's branded as whichever lab
// (AIM or Kings Highway) the pickup lead actually belongs to, with no
// CRM-facing links.
function pickupCustomerWrapper(title, bodyHtml, brand) {
  const b = pickupBrand(brand)
  const headerContent = b.logoUrl
    ? `<img src="${b.logoUrl}" height="28" alt="${b.name}" style="display:block;height:28px;width:auto" />`
    : `<span style="color:#fff;font-weight:700;font-size:16px">${b.name}</span>`
  return `
    <!DOCTYPE html>
    <html><body style="margin:0;padding:0;background:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
    <div style="max-width:600px;margin:40px auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.1)">
      <div style="background:${b.logoUrl ? '#fff' : b.color};padding:20px 32px;${b.logoUrl ? `border-bottom:3px solid ${b.color}` : ''}">
        ${headerContent}
      </div>
      <div style="padding:32px">
        <h2 style="color:#111;margin:0 0 12px;font-size:20px">${title}</h2>
        ${bodyHtml}
      </div>
      <div style="background:#f9fafb;padding:16px 32px;font-size:12px;color:#9ca3af">
        ${b.footer}
      </div>
    </div>
    </body></html>
  `
}

// Stage 1 — sent immediately on submission (see webLeads.js). Has the full
// set of fields straight from the pickup scheduler's request body, since
// those aren't all persisted as their own lead columns (folded into `notes`
// instead) — this is the one place they're available structured. `brand`
// isn't on the lead row yet at this call site (webLeads.js calls this
// before/alongside the insert), so it's passed through explicitly.
function pickupRequestedEmail({ doctorName, pickupAddress, pickupDate, pickupWindow, caseCount, instructions, brand, trackingNote = '' }) {
  const b = pickupBrand(brand)
  const rows = [
    ['Pickup address', pickupAddress],
    ['Preferred date', pickupDate],
    ['Time window', pickupWindow],
    ['Cases / boxes', caseCount],
    instructions && ['Special instructions', instructions],
  ].filter(Boolean)

  const rowsHtml = rows
    .map(([label, value]) => `
      <tr>
        <td style="padding:6px 12px 6px 0;color:#6b7280;white-space:nowrap;vertical-align:top">${label}</td>
        <td style="padding:6px 0;color:#111">${value}</td>
      </tr>`)
    .join('')

  return pickupCustomerWrapper("We've received your pickup request", `
    <p style="color:#374151;font-size:14px;line-height:1.6;margin:0 0 16px">
      Hi ${doctorName || 'there'}, thanks for scheduling a case pickup with ${b.name}.
      We've got your request and our team will have it confirmed shortly — you'll get another
      email once a courier is dispatched to collect your case.
    </p>
    <table style="width:100%;border-collapse:collapse;font-size:14px">${rowsHtml}</table>${trackingNote}
    <p style="color:#374151;font-size:14px;line-height:1.6;margin-top:20px">
      Questions or need to make a change? Call us at <strong>${b.phone}</strong>.
    </p>
  `, brand)
}

// Sent to the doctor when a scanned case comes in through the website
// (routes/scanSubmission.js), only while case tracking emails are on.
function scanReceivedEmail({ doctorName, fileCount, trackingNote = '' }) {
  const b = pickupBrand('Aim Dental')
  return pickupCustomerWrapper("We've received your scanned case", `
    <p style="color:#374151;font-size:14px;line-height:1.6;margin:0">
      Hi ${doctorName || 'there'}, thanks for sending your scanned case to ${b.name}.
      We've got it${fileCount ? ` (${fileCount} file${fileCount === 1 ? '' : 's'})` : ''} and our digital team will review it shortly.
    </p>${trackingNote}
    <p style="color:#374151;font-size:14px;line-height:1.6;margin-top:20px">
      Questions? Call us at <strong>${b.phone}</strong>.
    </p>
  `, 'Aim Dental')
}

// Stage 2 — sent when staff mark the pickup as dispatched (leads.js
// /:id/dispatch). Only has the saved lead row to work with, not the
// original structured form fields, so it stays deliberately simple. Unlike
// pickupRequestedEmail, `lead.brand` is a real column by this point, so it
// reads brand off the row instead of taking a separate param.
function pickupDispatchedEmail(lead) {
  const b = pickupBrand(lead.brand)
  return pickupCustomerWrapper('Your courier is on the way', `
    <p style="color:#374151;font-size:14px;line-height:1.6;margin:0 0 16px">
      Hi ${lead.doctor_name || 'there'}, a courier has been dispatched to collect your case.
      You'll get a final confirmation email once it arrives back at our lab.
    </p>
    <p style="color:#374151;font-size:14px;line-height:1.6">
      Anything come up? Call us at <strong>${b.phone}</strong>.
    </p>
  `, lead.brand)
}

// Stage 3 — sent when staff mark the pickup as received (leads.js
// /:id/receive).
function pickupReceivedEmail(lead) {
  const b = pickupBrand(lead.brand)
  return pickupCustomerWrapper("We've received your case", `
    <p style="color:#374151;font-size:14px;line-height:1.6;margin:0 0 16px">
      Hi ${lead.doctor_name || 'there'}, your case has arrived at ${b.name} and is
      now in our production queue. We'll be in touch if we need anything further.
    </p>
    <p style="color:#374151;font-size:14px;line-height:1.6">
      Questions on turnaround? Call us at <strong>${b.phone}</strong>.
    </p>
  `, lead.brand)
}

function emailWrapper(content, ctaLabel, ctaPath = '') {
  return `
    <!DOCTYPE html>
    <html><body style="margin:0;padding:0;background:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
    <div style="max-width:600px;margin:40px auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.1)">
      <div style="background:#06babe;padding:20px 32px">
        <span style="color:#fff;font-weight:700;font-size:16px">Aim Dental CRM</span>
      </div>
      <div style="padding:32px">${content}</div>
      <div style="padding:0 32px 32px">
        <a href="${primaryFrontendUrl()}${ctaPath}" style="display:inline-block;background:#06babe;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:600;font-size:14px">${ctaLabel} →</a>
      </div>
      <div style="background:#f9fafb;padding:16px 32px;font-size:12px;color:#9ca3af">
        Aim Dental Laboratory CRM — automated alert
      </div>
    </div>
    </body></html>
  `
}

function noActionWaitingLabel(lead) {
  const hoursWaiting = Math.floor((Date.now() - new Date(lead.last_contacted_at || lead.created_at)) / 3600000)
  return hoursWaiting >= 48 ? `${Math.floor(hoursWaiting / 24)} days` : `${hoursWaiting} hours`
}

// Sent once per lead to its assigned sales rep when it's sat unassigned-to-
// action for 48+ hours (no last_contacted_at, and none set since — see
// services/automations.js's `no_action_lead` key for the query/dedupe).
// Deliberately a lighter, sooner nudge than the 14-day `cold_lead` digest —
// this is meant to catch a lead before it ever reaches that point, not
// replace it. Takes an array, not a single lead — the recurring LinkedIn/
// Google Maps scrape intake often assigns several leads to the same rep at
// once, so more than one can cross the 48h threshold in the same run; this
// renders as one digest per rep rather than a flood of one-lead emails.
// Quote picked by day-of-month so the tone varies day to day without
// needing per-rep state.
function noActionLeadEmail(leads) {
  const quote = PUSH_QUOTES[new Date().getDate() % PUSH_QUOTES.length]
  const single = leads.length === 1

  const rows = leads.map((l) => `
    <tr>
      <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;font-weight:600">${l.doctor_name}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;color:#6b7280">${l.clinic_name || '—'}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;color:#f59e0b;white-space:nowrap">${noActionWaitingLabel(l)}</td>
    </tr>`).join('')

  const intro = single
    ? `${leads[0].clinic_name ? `${leads[0].clinic_name} — ` : ''}assigned to you, no contact logged in ${noActionWaitingLabel(leads[0])}.`
    : `${leads.length} leads assigned to you have no contact logged yet.`

  const table = single ? '' : `
    <table style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:24px">
      <thead><tr style="background:#f9fafb">
        <th style="text-align:left;padding:8px 12px;color:#6b7280;font-weight:600">Doctor</th>
        <th style="text-align:left;padding:8px 12px;color:#6b7280;font-weight:600">Clinic</th>
        <th style="text-align:left;padding:8px 12px;color:#6b7280;font-weight:600">Waiting</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>`

  const actionItems = single
    ? `<li>Call ${leads[0].doctor_name} to introduce yourself and ask about their case needs.</li>
       <li>No answer? Send a short follow-up email — even one line keeps momentum.</li>
       <li>Log what happened as a note, then mark the lead "Contacted" so it drops off this list.</li>`
    : `<li>Work down the list above — a quick call or email to each keeps momentum.</li>
       <li>No answer? A short follow-up email still counts — even one line.</li>
       <li>Log what happened as a note, then mark each lead "Contacted" so it drops off this list.</li>`

  return emailWrapper(`
    <h2 style="color:#111;margin:0 0 8px">🔔 ${single ? `${leads[0].doctor_name} is waiting on you` : `${leads.length} leads are waiting on you`}</h2>
    <p style="color:#6b7280;margin:0 0 20px">${intro}</p>
    <p style="color:${BRAND.deep};font-style:italic;font-size:14px;margin:0 0 24px;padding:12px 16px;background:${BRAND.tealMist};border-radius:8px;border-left:3px solid ${BRAND.teal}">
      "${quote}"
    </p>
    ${table}
    <p style="color:#111;font-weight:600;font-size:14px;margin:0 0 10px">Quick action items:</p>
    <ul style="color:#374151;font-size:14px;line-height:1.9;margin:0 0 4px;padding-left:20px">
      ${actionItems}
    </ul>
  `, 'Open Leads', '/leads')
}

module.exports = {
  sendEmail,
  primaryFrontendUrl,
  coldLeadEmail,
  caseDueEmail,
  lostRecoveryEmail,
  winStreakEmail,
  noActionLeadEmail,
  repReportEmail,
  salesRepDailyReportEmail,
  salesRepDailyReportEmailRedesigned,
  repCoachMessage,
  PUSH_QUOTES,
  unassignedLeadsReportEmail,
  pickupRequestedEmail,
  scanReceivedEmail,
  pickupDispatchedEmail,
  pickupReceivedEmail,
  pickupBrand,
}
