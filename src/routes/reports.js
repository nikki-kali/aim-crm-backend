const express = require('express')
const db = require('../config/db')
const auth = require('../middleware/auth')
const requireAdmin = require('../middleware/requireAdmin')
const rateLimiter = require('../middleware/rateLimiter')
const { sendEmail, primaryFrontendUrl } = require('../services/email')
const { computeRepSummary, sendRepWeeklyReport } = require('../services/weeklyRepReport')
const {
  buildUnassignedLeadsReportHtml, sendUnassignedLeadsReport,
  REPORT_TO: UL_REPORT_TO, REPORT_CC: UL_REPORT_CC,
} = require('../services/unassignedLeadsReport')
const {
  sendRepDailyReport, sendRepDailyReportForApproval, buildDailyReportHtml, computeDailyDoctorStatus,
  REPORT_CC: DAILY_REPORT_CC,
} = require('../services/salesRepDailyReport')
const { runEvidentReport, sendEvidentReportForApproval, sendBookedWipSummaryPreview, lastBusinessDayEasternDateString } = require('../services/evidentReport')
const { STALE_CLAIM_MINUTES, APPROVER_EMAIL, peekApprovalToken, consumeApprovalToken, markApprovalTokenSent, peekStaleUnsentClaim, claimFreshPreview } = require('../services/reportApproval')
const contentApprovalRequest = require('../services/contentApproval/requestEmail')
const winbackApproval = require('../services/winbackApproval')
const weeklyUpdate = require('../services/weeklyUpdate')
const { getCompanyTotalRevenue } = require('../services/clientRevenue')
const { claimJobRun, releaseJobRun } = require('../services/cronRuns')
const { resolveViewableRepId, fetchRepQ4Progress } = require('../services/repProgress')

const router = express.Router()

// GET /api/dashboard — matches both when mounted at /api/dashboard (path→/) or /api/reports (path→/dashboard)
router.get(['/', '/dashboard'], auth, async (req, res, next) => {
  try {
    const since7d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
    const coldThreshold = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString()

    const [kpiRes, coldRes, recentRes, brandRes, intakeRes, casePipelineRes, companyTotalRevenue] = await Promise.all([
      db.query(`
        SELECT
          (SELECT COUNT(*) FROM leads WHERE status NOT IN ('Won','Lost') AND is_archived=false) AS active_leads,
          (SELECT COUNT(*) FROM clients) AS total_clients,
          (SELECT COUNT(*) FROM leads WHERE status='Lost') AS lost_leads
      `),
      db.query(`
        SELECT * FROM leads
        WHERE status NOT IN ('Won','Lost') AND is_archived=false
          AND COALESCE(last_contacted_at, created_at) < $1
        ORDER BY last_contacted_at ASC NULLS FIRST LIMIT 5
      `, [coldThreshold]),
      db.query(`SELECT * FROM leads WHERE is_archived=false ORDER BY created_at DESC LIMIT 5`),
      db.query(`SELECT brand, total_revenue FROM clients`),
      db.query(`
        SELECT * FROM leads
        WHERE created_via='api' AND status='Lead' AND created_at >= $1
        ORDER BY created_at DESC LIMIT 10
      `, [since7d]),
      db.query(`
        SELECT status, COUNT(*) AS count FROM cases
        WHERE status != 'Completed'
        GROUP BY status ORDER BY status
      `).catch(() => ({ rows: [] })),
      getCompanyTotalRevenue(),
    ])

    res.json({
      kpis: { ...kpiRes.rows[0], total_revenue: companyTotalRevenue },
      cold_leads: coldRes.rows,
      recent_leads: recentRes.rows,
      brand_revenue: brandRes.rows,
      intake_leads: intakeRes.rows,
      case_pipeline: casePipelineRes.rows,
    })
  } catch (err) { next(err) }
})

// GET /api/reports/overview
router.get('/overview', auth, requireAdmin, async (req, res, next) => {
  try {
    const yearStart = `${new Date().getFullYear()}-01-01`

    const [leadsRes, clientsRes, brandRes, topClientsRes] = await Promise.all([
      db.query(
        `SELECT
          COUNT(*) FILTER (WHERE created_at >= $1) AS ytd_leads,
          COUNT(*) FILTER (WHERE status='Won' AND created_at >= $1) AS ytd_won,
          COUNT(*) FILTER (WHERE status='Lost' AND created_at >= $1) AS ytd_lost,
          COALESCE(SUM(estimated_value) FILTER (WHERE status='Won' AND created_at >= $1),0) AS ytd_revenue
         FROM leads`,
        [yearStart]
      ),
      db.query('SELECT COUNT(*) AS active_clients FROM clients'),
      db.query(
        `SELECT brand, COALESCE(SUM(estimated_value),0) AS revenue
         FROM leads WHERE status='Won' GROUP BY brand`
      ),
      db.query(
        `SELECT doctor_name, clinic_name, total_revenue FROM clients ORDER BY total_revenue DESC LIMIT 5`
      ),
    ])

    const l = leadsRes.rows[0]
    const total = Number(l.ytd_leads)
    const won = Number(l.ytd_won)
    res.json({
      ytd_leads: total,
      ytd_won: won,
      ytd_lost: Number(l.ytd_lost),
      ytd_revenue: Number(l.ytd_revenue),
      active_clients: Number(clientsRes.rows[0].active_clients),
      conversion_rate: total > 0 ? Math.round((won / total) * 100) : 0,
      brand_revenue: brandRes.rows,
      top_clients: topClientsRes.rows,
    })
  } catch (err) { next(err) }
})

// GET /api/reports/trends  (last 12 months)
router.get('/trends', auth, requireAdmin, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      `SELECT
        TO_CHAR(DATE_TRUNC('month', created_at), 'YYYY-MM') AS month,
        COUNT(*) AS leads,
        COUNT(*) FILTER (WHERE status='Won') AS won,
        COUNT(*) FILTER (WHERE status='Lost') AS lost,
        COALESCE(SUM(estimated_value) FILTER (WHERE status='Won'),0) AS revenue
       FROM leads
       WHERE created_at >= NOW() - INTERVAL '12 months'
       GROUP BY DATE_TRUNC('month', created_at)
       ORDER BY DATE_TRUNC('month', created_at)`
    )
    res.json(rows.map(r => ({
      ...r,
      leads: Number(r.leads),
      won: Number(r.won),
      lost: Number(r.lost),
      revenue: Number(r.revenue),
      conversion_rate: Number(r.leads) > 0 ? Math.round((Number(r.won) / Number(r.leads)) * 100) : 0,
    })))
  } catch (err) { next(err) }
})

// GET /api/reports/sources
router.get('/sources', auth, requireAdmin, async (req, res, next) => {
  try {
    const { brand } = req.query
    const params = []
    let filter = ''
    if (brand && brand !== 'All') { params.push(brand); filter = `AND brand=$${params.length}` }

    const { rows } = await db.query(
      `SELECT
        COALESCE(referral_source, lead_source, 'Unknown') AS source,
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE status='Won') AS won
       FROM leads WHERE 1=1 ${filter}
       GROUP BY source HAVING COUNT(*) >= 2
       ORDER BY total DESC`,
      params
    )
    const grandTotal = rows.reduce((s, r) => s + Number(r.total), 0)
    res.json(rows.map(r => ({
      source: r.source,
      count: Number(r.total),
      won: Number(r.won),
      pct: grandTotal > 0 ? Math.round((Number(r.total) / grandTotal) * 100) : 0,
      conversion_rate: Number(r.total) > 0 ? Math.round((Number(r.won) / Number(r.total)) * 100) : 0,
    })))
  } catch (err) { next(err) }
})

// GET /api/reports/top-performers
router.get('/top-performers', auth, requireAdmin, async (req, res, next) => {
  try {
    const [clientsRes, caseTypesRes, bestSourceRes] = await Promise.all([
      db.query('SELECT doctor_name, clinic_name, brand, total_revenue FROM clients ORDER BY total_revenue DESC LIMIT 10'),
      db.query(
        `SELECT case_interest AS case_type, COUNT(*) AS count,
          COUNT(*) FILTER (WHERE status='Won') AS won,
          COALESCE(SUM(estimated_value) FILTER (WHERE status='Won'),0) AS value
         FROM leads WHERE case_interest != ''
         GROUP BY case_interest ORDER BY count DESC`
      ),
      db.query(
        `SELECT COALESCE(referral_source, lead_source) AS source,
          COUNT(*) AS total, COUNT(*) FILTER (WHERE status='Won') AS won
         FROM leads GROUP BY source HAVING COUNT(*) >= 2
         ORDER BY (COUNT(*) FILTER (WHERE status='Won')::float / COUNT(*)) DESC LIMIT 1`
      ),
    ])
    res.json({
      top_clients: clientsRes.rows,
      case_types: caseTypesRes.rows.map(r => ({ ...r, count: Number(r.count), won: Number(r.won), value: Number(r.value) })),
      best_source: bestSourceRes.rows[0] || null,
    })
  } catch (err) { next(err) }
})

// POST /api/reports/send — generate + email a summary report
router.post('/send', auth, requireAdmin, async (req, res, next) => {
  try {
    const { email } = req.body
    if (!email || !email.includes('@')) return res.status(400).json({ error: 'Valid email is required' })

    const yearStart = `${new Date().getFullYear()}-01-01`
    const coldThreshold = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString()

    const [kpiRes, ytdRes, brandRes, topRes, coldRes, caseRes, companyTotalRevenue] = await Promise.all([
      db.query(`
        SELECT
          (SELECT COUNT(*) FROM leads WHERE status NOT IN ('Won','Lost')) AS active_leads,
          (SELECT COUNT(*) FROM leads WHERE status='Won') AS total_won,
          (SELECT COUNT(*) FROM leads WHERE status='Lost') AS total_lost,
          (SELECT COUNT(*) FROM clients) AS total_clients
      `),
      db.query(`
        SELECT
          COUNT(*) AS ytd_leads,
          COUNT(*) FILTER (WHERE status='Won') AS ytd_won,
          COUNT(*) FILTER (WHERE status='Lost') AS ytd_lost
        FROM leads WHERE created_at >= $1
      `, [yearStart]),
      db.query(`SELECT brand, COALESCE(SUM(total_revenue),0) AS revenue FROM clients GROUP BY brand ORDER BY revenue DESC`),
      db.query(`SELECT doctor_name, clinic_name, total_revenue FROM clients ORDER BY total_revenue DESC LIMIT 5`),
      db.query(`
        SELECT COUNT(*) AS count FROM leads
        WHERE status NOT IN ('Won','Lost') AND COALESCE(last_contacted_at, created_at) < $1
      `, [coldThreshold]),
      db.query(`SELECT COUNT(*) AS overdue FROM cases WHERE due_date < NOW() AND status != 'Delivered'`).catch(() => ({ rows: [{ overdue: 0 }] })),
      getCompanyTotalRevenue(),
    ])

    const kpi = { ...kpiRes.rows[0], open_cases: caseRes.rows[0]?.overdue ?? 0, total_revenue: companyTotalRevenue }
    const ytd = ytdRes.rows[0]
    const total = Number(ytd.ytd_leads)
    const won = Number(ytd.ytd_won)
    const convRate = total > 0 ? Math.round((won / total) * 100) : 0
    const now = new Date()
    const month = now.toLocaleString('en-US', { month: 'long', year: 'numeric' })

    const brandRows = brandRes.rows.map(b =>
      `<tr>
        <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6">${b.brand}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;font-weight:600;color:#06babe">$${Number(b.revenue).toLocaleString()}</td>
      </tr>`
    ).join('')

    const topRows = topRes.rows.map((c, i) =>
      `<tr>
        <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;color:#9ca3af">${i + 1}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;font-weight:600">${c.doctor_name}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;color:#6b7280">${c.clinic_name || '—'}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;font-weight:600;color:#06babe">$${Number(c.total_revenue).toLocaleString()}</td>
      </tr>`
    ).join('')

    const html = `
      <!DOCTYPE html>
      <html><body style="margin:0;padding:0;background:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
      <div style="max-width:640px;margin:40px auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.08)">

        <!-- Header -->
        <div style="background:linear-gradient(135deg,#06babe,#207290);padding:28px 32px">
          <p style="color:rgba(255,255,255,0.8);font-size:13px;margin:0 0 4px">Aim Dental Laboratory</p>
          <h1 style="color:#fff;margin:0;font-size:22px;font-weight:700">CRM Summary Report</h1>
          <p style="color:rgba(255,255,255,0.75);margin:6px 0 0;font-size:14px">${month} · Generated ${now.toLocaleDateString('en-US', { weekday:'long', month:'long', day:'numeric' })}</p>
        </div>

        <!-- KPI Row -->
        <div style="display:flex;padding:24px 32px;gap:0;background:#f9fafb;border-bottom:1px solid #f3f4f6">
          ${[
            ['Active Leads', kpi.active_leads, '#06babe'],
            ['Total Clients', kpi.total_clients, '#207290'],
            ['Total Revenue', `$${Number(kpi.total_revenue).toLocaleString()}`, '#16a34a'],
            ['Open Cases', kpi.open_cases, '#6b7280'],
          ].map(([label, val, color]) => `
            <div style="flex:1;text-align:center;padding:12px 8px">
              <p style="margin:0;font-size:22px;font-weight:700;color:${color}">${val}</p>
              <p style="margin:4px 0 0;font-size:11px;color:#9ca3af;text-transform:uppercase;letter-spacing:.05em">${label}</p>
            </div>
          `).join('')}
        </div>

        <div style="padding:28px 32px">

          <!-- YTD Performance -->
          <h2 style="color:#111;font-size:16px;margin:0 0 16px;padding-bottom:8px;border-bottom:2px solid #06babe">${now.getFullYear()} Performance</h2>
          <div style="display:flex;gap:16px;margin-bottom:28px">
            ${[
              ['Leads Generated', total],
              ['Leads Won', won, '#16a34a'],
              ['Leads Lost', Number(ytd.ytd_lost), '#ef4444'],
              ['Conversion Rate', `${convRate}%`, convRate >= 50 ? '#16a34a' : '#f59e0b'],
            ].map(([label, val, color='#111']) => `
              <div style="flex:1;background:#f9fafb;border-radius:10px;padding:14px;text-align:center">
                <p style="margin:0;font-size:20px;font-weight:700;color:${color}">${val}</p>
                <p style="margin:4px 0 0;font-size:11px;color:#9ca3af">${label}</p>
              </div>
            `).join('')}
          </div>

          <!-- Revenue by Brand -->
          <h2 style="color:#111;font-size:16px;margin:0 0 12px;padding-bottom:8px;border-bottom:2px solid #06babe">Revenue by Brand</h2>
          <table style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:28px">
            <thead><tr style="background:#f9fafb">
              <th style="text-align:left;padding:8px 12px;color:#6b7280;font-weight:600">Brand</th>
              <th style="text-align:left;padding:8px 12px;color:#6b7280;font-weight:600">Revenue</th>
            </tr></thead>
            <tbody>${brandRows}</tbody>
          </table>

          <!-- Top Clients -->
          <h2 style="color:#111;font-size:16px;margin:0 0 12px;padding-bottom:8px;border-bottom:2px solid #06babe">Top 5 Clients</h2>
          <table style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:28px">
            <thead><tr style="background:#f9fafb">
              <th style="text-align:left;padding:8px 12px;color:#6b7280;font-weight:600">#</th>
              <th style="text-align:left;padding:8px 12px;color:#6b7280;font-weight:600">Doctor</th>
              <th style="text-align:left;padding:8px 12px;color:#6b7280;font-weight:600">Clinic</th>
              <th style="text-align:left;padding:8px 12px;color:#6b7280;font-weight:600">Revenue</th>
            </tr></thead>
            <tbody>${topRows}</tbody>
          </table>

          <!-- Alerts -->
          <div style="background:#fff8f0;border:1px solid #fed7aa;border-radius:10px;padding:16px 20px;margin-bottom:8px">
            <p style="margin:0;font-size:14px;color:#92400e">
              ⚠ <strong>${Number(coldRes.rows[0].count)} cold lead${Number(coldRes.rows[0].count) !== 1 ? 's' : ''}</strong> need follow-up (no contact in 14+ days)
              &nbsp;&nbsp;·&nbsp;&nbsp;
              🔴 <strong>${Number(caseRes.rows[0].overdue)} overdue case${Number(caseRes.rows[0].overdue) !== 1 ? 's' : ''}</strong> past due date
            </p>
          </div>

        </div>

        <!-- CTA -->
        <div style="padding:0 32px 28px">
          <a href="${primaryFrontendUrl()}/dashboard" style="display:inline-block;background:#06babe;color:#fff;padding:12px 28px;border-radius:10px;text-decoration:none;font-weight:600;font-size:14px">Open CRM Dashboard →</a>
        </div>

        <!-- Footer -->
        <div style="background:#f9fafb;padding:16px 32px;font-size:12px;color:#9ca3af;border-top:1px solid #f3f4f6">
          Aim Dental Laboratory CRM · This report was requested by ${req.user.name || req.user.email}
        </div>
      </div>
      </body></html>
    `

    await sendEmail({ to: email, subject: `Aim Dental CRM — ${month} Summary Report`, html })
    res.json({ success: true, message: `Report sent to ${email}` })
  } catch (err) { next(err) }
})

// GET /api/reports/operations
router.get('/operations', auth, requireAdmin, async (req, res, next) => {
  try {
    const [volumeRes, techRes, caseTypeRes, stageRes] = await Promise.all([
      db.query(`
        SELECT
          COUNT(*) AS total_cases,
          COUNT(*) FILTER (WHERE status='Completed') AS completed,
          COUNT(*) FILTER (WHERE status NOT IN ('Completed','Dispatched')) AS active,
          COUNT(*) FILTER (WHERE due_date < NOW() AND status != 'Completed') AS overdue,
          COALESCE(SUM(value),0) AS total_value,
          COALESCE(AVG(value),0) AS avg_value
        FROM cases
      `),
      db.query(`
        SELECT
          COALESCE(assigned_technician, 'Unassigned') AS technician,
          COUNT(*) AS total,
          COUNT(*) FILTER (WHERE status='Completed') AS completed,
          COALESCE(SUM(value),0) AS value
        FROM cases
        GROUP BY assigned_technician ORDER BY total DESC
      `),
      db.query(`
        SELECT
          case_type, COUNT(*) AS total,
          COUNT(*) FILTER (WHERE status='Completed') AS completed,
          COALESCE(AVG(value),0) AS avg_value,
          COALESCE(SUM(value),0) AS total_value
        FROM cases WHERE case_type IS NOT NULL AND case_type != ''
        GROUP BY case_type ORDER BY total DESC
      `),
      db.query(`
        SELECT status, COUNT(*) AS count, COALESCE(SUM(value),0) AS value
        FROM cases GROUP BY status ORDER BY status
      `),
    ])
    res.json({
      volume: volumeRes.rows[0],
      technicians: techRes.rows.map(r => ({ ...r, total: Number(r.total), completed: Number(r.completed), value: Number(r.value) })),
      case_types: caseTypeRes.rows.map(r => ({ ...r, total: Number(r.total), completed: Number(r.completed), avg_value: Number(r.avg_value), total_value: Number(r.total_value) })),
      by_stage: stageRes.rows.map(r => ({ ...r, count: Number(r.count), value: Number(r.value) })),
    })
  } catch (err) { next(err) }
})

// GET /api/reports/my-summary — rep-scoped KPIs and recent leads
router.get('/my-summary', auth, async (req, res, next) => {
  try {
    const summary = await computeRepSummary(req.user.id)
    const { rows: recentLeads } = await db.query(
      `SELECT doctor_name, clinic_name, status, estimated_value, created_at
       FROM leads WHERE assigned_to=$1 AND is_archived=false
       ORDER BY created_at DESC LIMIT 10`,
      [req.user.id]
    )
    res.json({
      ...summary,
      recent_leads: recentLeads,
      rep: { id: req.user.id, name: req.user.name, email: req.user.email },
    })
  } catch (err) { next(err) }
})

// POST /api/reports/my-summary/email — email the rep's own weekly report to
// themselves, no cc. (The old Monday automated send to every rep, cc'd to
// leadership, has been retired — the Sales Rep Daily Report, a weekday
// send to James/William cc'd to Yoel, replaces it. See
// jobs/salesRepDailyReport.js.)
router.post('/my-summary/email', auth, async (req, res, next) => {
  try {
    await sendRepWeeklyReport(
      { id: req.user.id, name: req.user.name, email: req.user.email },
      { cc: [] }
    )
    res.json({ success: true, message: `Report sent to ${req.user.email}` })
  } catch (err) { next(err) }
})

// GET /api/reports/unassigned-leads-report/preview — admin-only HTML
// preview of the Monday-morning unassigned-leads report, without sending.
router.get('/unassigned-leads-report/preview', auth, requireAdmin, async (req, res, next) => {
  try {
    const { html } = await buildUnassignedLeadsReportHtml()
    res.set('Content-Type', 'text/html').send(html)
  } catch (err) { next(err) }
})

// POST /api/reports/unassigned-leads-report/send — admin-only manual
// trigger. Body: { to?, include_cc?, test? }. `to` defaults to UL_REPORT_TO
// (media@aimdentallab.com); `include_cc` (default true) is the real
// UL_REPORT_CC leadership list; `test` marks the send clearly so it can't
// be mistaken for a real automated send.
router.post('/unassigned-leads-report/send', auth, requireAdmin, async (req, res, next) => {
  try {
    const { to, include_cc = true, test = false } = req.body
    const result = await sendUnassignedLeadsReport({
      to: to || undefined,
      cc: include_cc ? UL_REPORT_CC : [],
      test,
    })
    res.json({
      success: true,
      message: `${test ? 'Test report' : 'Report'} (${result.count} lead${result.count === 1 ? '' : 's'}) sent to ${to || UL_REPORT_TO}${include_cc ? ` (cc: ${UL_REPORT_CC.join(', ')})` : ''}`,
    })
  } catch (err) { next(err) }
})

// GET /api/reports/sales-rep-daily-report/preview?rep_id=... — admin-only
// HTML preview of exactly what a rep's daily report email looks like,
// without sending anything. Defaults to the requesting admin's own data
// if rep_id is omitted.
router.get('/sales-rep-daily-report/preview', auth, requireAdmin, async (req, res, next) => {
  try {
    const repId = req.query.rep_id || req.user.id
    const { rows } = await db.query(`SELECT id, name, email FROM users WHERE id=$1`, [repId])
    if (!rows[0]) return res.status(404).json({ error: 'Rep not found' })
    const dateStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
    const status = await computeDailyDoctorStatus(repId, dateStr)
    const { html } = await buildDailyReportHtml(rows[0].name || rows[0].email, rows[0].email, dateStr, status)
    res.set('Content-Type', 'text/html').send(html)
  } catch (err) { next(err) }
})

// POST /api/reports/sales-rep-daily-report/send — admin-only manual
// trigger. Body: { rep_id, to?, include_cc?, test? }. Omit `to` to send to
// the rep's own address; pass it to redirect the send elsewhere (a test
// to the admin's own inbox) without changing whose numbers are reported.
// `include_cc` defaults true (Yoel Klein); `test` marks the send with a
// "TEST —" subject prefix and banner, same convention as every other
// manual-send route in this file.
router.post('/sales-rep-daily-report/send', auth, requireAdmin, async (req, res, next) => {
  try {
    const { rep_id, to, include_cc = true, test = false } = req.body
    if (!rep_id) return res.status(400).json({ error: 'rep_id is required' })
    const { rows } = await db.query(`SELECT id, name, email FROM users WHERE id=$1`, [rep_id])
    if (!rows[0]) return res.status(400).json({ error: 'rep_id must be an existing user' })

    await sendRepDailyReport(rows[0], { to, cc: include_cc ? DAILY_REPORT_CC : [], test })
    res.json({ success: true, message: `${test ? 'Test report' : 'Report'} sent to ${to || rows[0].email}${include_cc ? ` (cc: ${DAILY_REPORT_CC.join(', ')})` : ''}` })
  } catch (err) { next(err) }
})

// POST /api/reports/evident-report/send — admin-only manual trigger, runs
// the full pipeline once (fetch → parse → build → send → log) and
// reports which stage it reached. No `test`/redirect flag like the other
// manual-send routes have — unlike a per-rep report, there's no
// alternate target to redirect this to; it always sends to the real
// recipients and logs against the real day. evident_report_log.date's
// UNIQUE constraint means a same-day re-run fails loudly (a clear error
// response) rather than silently duplicating or overwriting that day's
// figures.
router.post('/evident-report/send', auth, requireAdmin, async (req, res, next) => {
  try {
    const result = await runEvidentReport()
    res.json({ success: true, subject: result.subject, missing: result.aggregate.missing })
  } catch (err) { next(err) }
})

// POST /api/reports/evident-report/resend — admin-only. A corrected copy of
// today's Leadership Dashboard to the same recipients, with "Updated: " in
// front of the subject, after the day's report already went out (user,
// 2026-12-04, when the morning's report was sent before a fix was deployed).
// Once per day: a second call is refused. Nothing is logged, so the first
// send stays the day's figures of record. Answers 202 right away and sends
// in the background (the build takes minutes); media@ is bcc'd as always.
router.post('/evident-report/resend', auth, requireAdmin, async (req, res, next) => {
  try {
    // Keyed on the report's own day (the one runEvidentReport sends), and
    // refused if the run record can't be written.
    const day = lastBusinessDayEasternDateString()
    if (!(await claimJobRun('evident-report-resend', day, 'admin', undefined, { failOpen: false }))) {
      return res.status(409).json({ error: `The dashboard for ${day} was already re-sent, or the run record could not be written.` })
    }
    res.status(202).json({ accepted: true, message: 'Building and sending the corrected dashboard now; it takes a few minutes.' })
    // With resend, nothing runs after the email is sent, so a failure means it
    // was not sent and the claim is freed for another try.
    runEvidentReport({ resend: true, runDate: day })
      .then((r) => console.log(`[reports] corrected dashboard re-sent: ${r.subject}`))
      .catch(async (err) => {
        console.error('[reports] corrected dashboard re-send failed:', err)
        await releaseJobRun('evident-report-resend', day)
      })
  } catch (err) { next(err) }
})

// POST /api/reports/evident-report/preview — admin-only, body { to }: the
// last business day's Leadership Dashboard, marked PREVIEW, to media@ or the
// approver only (user, 2026-12-11), with no approval button. Answers 202 and
// builds in the background (it takes minutes). Nothing goes to leadership and
// nothing is logged; the corrected send to leadership is /evident-report/resend.
const DASHBOARD_PREVIEW_TO = ['media@aimdentallab.com', APPROVER_EMAIL]
router.post('/evident-report/preview', auth, requireAdmin, async (req, res, next) => {
  try {
    const to = String((req.body && req.body.to) || '').trim().toLowerCase()
    if (!DASHBOARD_PREVIEW_TO.includes(to)) return res.status(400).json({ error: `to must be one of ${DASHBOARD_PREVIEW_TO.join(', ')}` })
    res.status(202).json({ accepted: true, message: `Building the dashboard preview for ${to}; it takes a few minutes.` })
    sendEvidentReportForApproval({ previewTo: to })
      .then((r) => console.log(`[reports] dashboard preview sent to ${to}: ${r.subject}`))
      .catch((err) => console.error(`[reports] dashboard preview to ${to} failed:`, err))
  } catch (err) { next(err) }
})

// POST /api/reports/case-status-report/preview — admin-only, body { to }: the
// Daily Case Status Report (services/caseStatusReport.js) as of today, marked
// PREVIEW, to media@ or the approver only. The daily send follows the morning
// Evident sync (jobs/evidentCrmSync.js).
router.post('/case-status-report/preview', auth, requireAdmin, async (req, res, next) => {
  try {
    const to = String((req.body && req.body.to) || '').trim().toLowerCase()
    if (!DASHBOARD_PREVIEW_TO.includes(to)) return res.status(400).json({ error: `to must be one of ${DASHBOARD_PREVIEW_TO.join(', ')}` })
    const { sendCaseStatusReport } = require('../services/caseStatusReport')
    const { todayEt } = require('../services/cronRuns')
    const result = await sendCaseStatusReport(todayEt(), { to: [to], test: true })
    res.json({ success: true, message: `Preview sent to ${to}.`, subject: result.subject, summary: result.summary })
  } catch (err) { next(err) }
})

// POST /api/reports/evident-report/send-for-approval — admin-only. Emails
// APPROVER_EMAIL a preview with an "Approve & Send" button instead of
// sending to real leadership directly — see services/reportApproval.js.
router.post('/evident-report/send-for-approval', auth, requireAdmin, async (req, res, next) => {
  try {
    const result = await sendEvidentReportForApproval()
    res.json({ success: true, message: `Report preview sent to ${APPROVER_EMAIL} for approval.`, subject: result.subject })
  } catch (err) { next(err) }
})

// POST /api/reports/booked-wip-summary/preview — admin-only. Emails
// APPROVER_EMAIL the Booked Cases & WIP table built from today's live
// figures. The real send to BOOKED_WIP_SUMMARY_TO happens only after the
// Leadership Dashboard goes out (services/evidentReport/index.js).
// Optional body { to: 'media@aimdentallab.com' } sends it to media@ instead
// (user, 2026-12-01); no other address is accepted.
const BOOKED_WIP_PREVIEW_TO = ['media@aimdentallab.com', APPROVER_EMAIL]
router.post('/booked-wip-summary/preview', auth, requireAdmin, async (req, res, next) => {
  try {
    const to = req.body && req.body.to ? String(req.body.to).trim().toLowerCase() : APPROVER_EMAIL
    if (!BOOKED_WIP_PREVIEW_TO.includes(to)) return res.status(400).json({ error: `to must be one of ${BOOKED_WIP_PREVIEW_TO.join(', ')}` })
    const result = await sendBookedWipSummaryPreview({ to: [to] })
    if (!result.sent) return res.status(502).json({ error: `Preview not sent: ${result.reason}` })
    res.json({ success: true, message: `Preview sent to ${to}.`, subject: result.subject })
  } catch (err) { next(err) }
})

// POST /api/reports/yoel-followup/preview — admin-only. Emails APPROVER_EMAIL
// (only) the Monday/Wednesday/Friday follow-up on Yoel's doctors, marked
// PREVIEW, as of the last business day. The real send to Ben is the
// yoel-doctor-followup cron job.
router.post('/yoel-followup/preview', auth, requireAdmin, async (req, res, next) => {
  try {
    const { sendYoelFollowup } = require('../services/yoelDoctorFollowup')
    const result = await sendYoelFollowup(lastBusinessDayEasternDateString(), { to: [APPROVER_EMAIL], test: true })
    if (!result.sent) return res.status(409).json({ error: `Preview not sent: ${result.reason}` })
    res.json({ success: true, message: `Preview sent to ${APPROVER_EMAIL}.`, subject: result.subject, counts: result.counts })
  } catch (err) { next(err) }
})

// POST /api/reports/frederick-leads/preview — admin-only. Emails APPROVER_EMAIL
// (only) Frederick's Monday/Wednesday/Friday leads report, marked PREVIEW, as
// of the last business day. The real send is the frederick-leads-report job.
router.post('/frederick-leads/preview', auth, requireAdmin, async (req, res, next) => {
  try {
    const { sendFrederickLeadsReport } = require('../services/repLeadsReport')
    const result = await sendFrederickLeadsReport(lastBusinessDayEasternDateString(), { to: [APPROVER_EMAIL], test: true })
    if (!result.sent) return res.status(409).json({ error: `Preview not sent: ${result.reason}` })
    res.json({ success: true, message: `Preview sent to ${APPROVER_EMAIL}.`, subject: result.subject, counts: result.counts })
  } catch (err) { next(err) }
})

// POST /api/reports/sales-rep-daily-report/send-for-approval — admin-only,
// body: { rep_id }. Same approval-button flow as above, for one rep's
// Daily Sales Report.
router.post('/sales-rep-daily-report/send-for-approval', auth, requireAdmin, async (req, res, next) => {
  try {
    const { rep_id } = req.body
    if (!rep_id) return res.status(400).json({ error: 'rep_id is required' })
    const { rows } = await db.query(`SELECT id, name, email FROM users WHERE id=$1`, [rep_id])
    if (!rows[0]) return res.status(400).json({ error: 'rep_id must be an existing user' })
    const result = await sendRepDailyReportForApproval(rows[0])
    res.json({ success: true, message: `Preview sent to ${APPROVER_EMAIL} for approval.`, subject: result.subject })
  } catch (err) { next(err) }
})

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

const resultPage = (title, message, ok) => `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title></head>
<body style="margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f7faf9;padding:60px 20px;text-align:center">
  <div style="max-width:420px;margin:0 auto;background:#fff;border-radius:16px;padding:36px 30px;box-shadow:0 4px 20px rgba(0,0,0,.06)">
    <div style="font-size:34px;margin-bottom:12px">${ok ? '✅' : '⚠️'}</div>
    <h1 style="margin:0 0 10px;font-size:19px;color:#10353f">${escapeHtml(title)}</h1>
    <p style="margin:0;font-size:14px;color:#5b7a86;line-height:1.5">${escapeHtml(message)}</p>
  </div>
</body></html>`

const EXPIRED_MESSAGE = 'This approval link has already been used, or is more than 24 hours old. Ask for a fresh preview if you still want to send this report.'

// Real, deliberate confirmation page — a plain HTML form, not a link, so
// only an actual browser submit (not an automated safety-scanner's GET
// pre-fetch of the email's link) reaches POST /approve below and claims
// the token. `token` rides in a hidden field rather than the query string.
const confirmPage = (label, detail, token) => `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Confirm send</title></head>
<body style="margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f7faf9;padding:60px 20px;text-align:center">
  <div style="max-width:420px;margin:0 auto;background:#fff;border-radius:16px;padding:36px 30px;box-shadow:0 4px 20px rgba(0,0,0,.06)">
    <div style="font-size:34px;margin-bottom:12px">📤</div>
    <h1 style="margin:0 0 10px;font-size:19px;color:#10353f">Send ${escapeHtml(label)}?</h1>
    <p style="margin:0 0 22px;font-size:14px;color:#5b7a86;line-height:1.5">${escapeHtml(detail)}</p>
    <form method="POST" action="/api/reports/approve">
      <input type="hidden" name="token" value="${escapeHtml(token)}">
      <button type="submit" style="display:inline-block;padding:12px 28px;background:#059669;color:#fff;border:none;text-decoration:none;font-weight:600;font-size:14px;border-radius:10px;font-family:-apple-system,sans-serif;cursor:pointer">Confirm &amp; Send</button>
    </form>
  </div>
</body></html>`

// Report-type-specific label/detail for the confirmation page — a
// read-only lookup (for the rep's name), safe to run every time this page
// loads, unlike the actual send it's describing.
async function describeClaimForConfirmation(claim) {
  if (claim.report_type === 'evident-report') {
    return { label: 'the Daily Leadership Dashboard', detail: `This will send the Daily Leadership Dashboard for ${claim.report_date} to leadership now.` }
  }
  if (claim.report_type === 'sales-rep-daily-report') {
    const { rows } = await db.query(`SELECT name, email FROM users WHERE id=$1`, [claim.rep_id])
    if (!rows[0]) return null
    return { label: `${rows[0].name || rows[0].email}'s Daily Sales Report`, detail: `This will send ${rows[0].name || rows[0].email}'s Daily Sales Report for ${claim.report_date} now.` }
  }
  if (claim.report_type === weeklyUpdate.REPORT_TYPE) {
    const u = weeklyUpdate.describe()
    return { label: 'the marketing weekly update', detail: 'This will send "' + u.subject + '" (week ending ' + u.week + ') from noreply@aimdentallab.com now: ' + weeklyUpdate.RECIPIENTS_TEXT + '. (Email version ' + u.version + ')' }
  }
  if (claim.report_type === winbackApproval.REPORT_TYPE) {
    return { label: 'the Dormant Accounts Re-engagement approval email', detail: 'This will send the Dormant Accounts Re-engagement approval email, with the presentation and playbook PDFs attached, from noreply@aimdentallab.com now: ' + winbackApproval.RECIPIENTS_TEXT + '. (Email version ' + winbackApproval.VERSION + ')' }
  }
  if (claim.report_type === contentApprovalRequest.ARTICLES_REPORT_TYPE) {
    return { label: 'the articles for approval email', detail: 'This will send the articles-for-approval email (with the questions for the lab) from noreply@aimdentallab.com to leadership now, as a new email: to execassistant@aimdentallab.com, cc ben@aimdentallab.com and stephenm@aimdentallab.com, bcc media@aimdentallab.com. (Email version ' + contentApprovalRequest.ARTICLES_VERSION + ')' }
  }
  if (claim.report_type === contentApprovalRequest.FOLLOWUP_REPORT_TYPE) {
    return { label: 'the content approval follow-up', detail: 'This will send the follow-up from noreply@aimdentallab.com to leadership now, as a reply in the original thread: to execassistant@aimdentallab.com, cc ben@aimdentallab.com and stephenm@aimdentallab.com, bcc media@aimdentallab.com. (Email version ' + contentApprovalRequest.FOLLOWUP_VERSION + ')' }
  }
  if (claim.report_type === contentApprovalRequest.REPORT_TYPE) {
    return { label: 'the content approval request', detail: 'This will email the content approval request to leadership now: to execassistant@aimdentallab.com, cc ben@aimdentallab.com and stephenm@aimdentallab.com, bcc media@aimdentallab.com. (Email version ' + contentApprovalRequest.TEMPLATE_VERSION + ')' }
  }
  return null
}

// GET /api/reports/approve?token=... — public, no auth, read-only. Shows a
// confirmation page; does NOT send anything or consume the token. Email
// providers/clients routinely pre-fetch links in incoming mail to scan
// them for safety — an earlier version of this route sent the real report
// directly from this GET handler, which meant that automated pre-fetch
// silently burned the single-use token (and sent the real report) before
// a human ever clicked "Approve & Send". Splitting the flow so GET only
// *describes* what a following POST would do fixes that: a safety scanner
// fetching this page is inert, since peekApprovalToken (unlike
// consumeApprovalToken) never marks the token used.
router.get('/approve', rateLimiter({ windowMs: 10 * 60 * 1000, max: 20 }), async (req, res) => {
  try {
    const { token } = req.query
    if (!token) return res.status(400).send(resultPage('Missing link', 'This approval link is missing its token.', false))

    const claim = await peekApprovalToken(token)
    if (!claim) {
      const stale = await peekStaleUnsentClaim(token)
      if (stale && FRESH_PREVIEW_TYPES.includes(stale.report_type)) return res.send(freshPreviewPage(token))
      return res.status(410).send(resultPage('Link expired or already used', EXPIRED_MESSAGE, false))
    }

    const desc = await describeClaimForConfirmation(claim)
    if (!desc) return res.status(400).send(resultPage('Unknown report', 'This link points to a report this server no longer recognizes.', false))

    return res.send(confirmPage(desc.label, desc.detail, token))
  } catch (err) {
    console.error('[reports] approval confirm-page failed:', err)
    return res.status(500).send(resultPage('Something went wrong', `Couldn't load this confirmation page. ${err.message || ''}`, false))
  }
})

// POST /api/reports/approve — public, no auth, the only route that
// actually sends. Reached solely by a real submit of the confirmation
// page's form above (a plain <form> POST, not a link a scanner would
// pre-fetch). Approving always re-runs the real send fresh (fetching live
// data at click time) rather than replaying the preview's own snapshot —
// same "always current, never a stale replay" rule as every real send in
// this pipeline. `title`/`message` below can carry a rep's name/email
// (from the CRM's own admin-editable `users` table) or a raw error
// message — neither is a hardcoded constant, so both are HTML-escaped
// before interpolation rather than trusted.
router.post('/approve', rateLimiter({ windowMs: 10 * 60 * 1000, max: 20 }), async (req, res) => {
  try {
    const { token } = req.body || {}
    if (!token) return res.status(400).send(resultPage('Missing link', 'This approval link is missing its token.', false))

    const claim = await consumeApprovalToken(token)
    if (!claim) return res.status(410).send(resultPage('Link expired or already used', EXPIRED_MESSAGE, false))

    const result = await sendApprovedReport(claim)
    // Only a marker for the fresh-preview offer; it never allows a re-send.
    await markApprovalTokenSent(token).catch((err) => console.error('[reports] could not mark approval link as sent:', err))
    return res.status(result.status || 200).send(resultPage(result.title, result.message, result.ok))
  } catch (err) {
    console.error('[reports] approval send failed:', err)
    // The link stays used: part of the send may already have gone out, so it
    // is never re-run from here. If nothing went out, opening the link again
    // in a few minutes offers a fresh preview instead.
    return res.status(500).send(resultPage('Something went wrong', `The report may not have been sent. Check the recipients' inbox before doing anything else. If it was not sent, open the approval link again in ${STALE_CLAIM_MINUTES} minutes to get a fresh preview. ${err.message || ''}`, false))
  }
})

// Report types whose preview can be re-created for the approver.
const FRESH_PREVIEW_TYPES = ['sales-rep-daily-report', 'evident-report']
const freshPreviewPage = (token) => `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Send didn't finish</title></head>
<body style="margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f7faf9;padding:60px 20px;text-align:center">
  <div style="max-width:420px;margin:0 auto;background:#fff;border-radius:16px;padding:36px 30px;box-shadow:0 4px 20px rgba(0,0,0,.06)">
    <div style="font-size:34px;margin-bottom:12px">⏳</div>
    <h1 style="margin:0 0 10px;font-size:19px;color:#10353f">This send didn't finish</h1>
    <p style="margin:0 0 22px;font-size:14px;color:#5b7a86;line-height:1.5">This link was clicked, but the report was never sent (for example, the server restarted). Nothing went out. Get a fresh preview in your inbox and approve that one.</p>
    <form method="POST" action="/api/reports/approve/fresh-preview">
      <input type="hidden" name="token" value="${escapeHtml(token)}">
      <button type="submit" style="display:inline-block;padding:12px 28px;background:#207290;color:#fff;border:none;font-weight:600;font-size:14px;border-radius:10px;font-family:-apple-system,sans-serif;cursor:pointer">Email me a fresh preview</button>
    </form>
  </div>
</body></html>`

// POST /api/reports/approve/fresh-preview — public, like /approve. For a
// clicked link whose send never finished: emails a NEW approval preview to
// the approver only (never to the report's recipients). Taken once.
router.post('/approve/fresh-preview', rateLimiter({ windowMs: 10 * 60 * 1000, max: 10 }), async (req, res) => {
  try {
    const { token } = req.body || {}
    if (!token) return res.status(400).send(resultPage('Missing link', 'This approval link is missing its token.', false))
    const claim = await claimFreshPreview(token)
    if (!claim || !FRESH_PREVIEW_TYPES.includes(claim.report_type)) return res.status(410).send(resultPage('Link expired or already used', EXPIRED_MESSAGE, false))
    if (claim.report_type === 'sales-rep-daily-report') {
      const { rows } = await db.query(`SELECT id, name, email FROM users WHERE id=$1`, [claim.rep_id])
      if (!rows[0]) return res.status(404).send(resultPage('Rep not found', 'The rep this report was for no longer exists.', false))
      await sendRepDailyReportForApproval(rows[0], claim.report_date)
    } else {
      await sendEvidentReportForApproval()
    }
    return res.send(resultPage('Fresh preview sent', `A new preview is on its way to ${APPROVER_EMAIL}. Approve that one.`, true))
  } catch (err) {
    console.error('[reports] fresh preview failed:', err)
    return res.status(500).send(resultPage('Something went wrong', `Couldn't send a fresh preview. ${err.message || ''}`, false))
  }
})

// Runs the real send for a claimed approval link. Returns the page to show.
async function sendApprovedReport(claim) {
  if (claim.report_type === 'evident-report') {
    await runEvidentReport()
    return { ok: true, title: 'Sent!', message: 'The Daily Leadership Dashboard has been sent to leadership.' }
  }
  if (claim.report_type === 'sales-rep-daily-report') {
    const { rows } = await db.query(`SELECT id, name, email FROM users WHERE id=$1`, [claim.rep_id])
    if (!rows[0]) return { ok: false, status: 404, title: 'Rep not found', message: 'The rep this report was for no longer exists.' }
    await sendRepDailyReport(rows[0], { dateStr: claim.report_date })
    return { ok: true, title: 'Sent!', message: `${rows[0].name || rows[0].email}'s Daily Sales Report has been sent.` }
  }
  if (claim.report_type === weeklyUpdate.REPORT_TYPE) {
    const u = await weeklyUpdate.sendWeeklyUpdate()
    return { ok: true, title: 'Sent!', message: 'The marketing weekly update (week ending ' + u.week + ') has been sent to leadership.' }
  }
  if (claim.report_type === winbackApproval.REPORT_TYPE) {
    await winbackApproval.sendWinbackApproval()
    return { ok: true, title: 'Sent!', message: 'The Dormant Accounts Re-engagement email has been sent to leadership.' }
  }
  if (claim.report_type === contentApprovalRequest.ARTICLES_REPORT_TYPE) {
    await contentApprovalRequest.sendContentApprovalArticles()
    return { ok: true, title: 'Sent!', message: 'The articles email has been sent to leadership.' }
  }
  if (claim.report_type === contentApprovalRequest.FOLLOWUP_REPORT_TYPE) {
    const result = await contentApprovalRequest.sendContentApprovalFollowup()
    if (!result.sent) return { ok: true, title: 'Nothing to send', message: 'Every upcoming post already has a decision, so no follow-up was sent.' }
    return { ok: true, title: 'Sent!', message: 'The follow-up has been sent to leadership.' }
  }
  if (claim.report_type === contentApprovalRequest.REPORT_TYPE) {
    await contentApprovalRequest.sendContentApprovalRequest()
    return { ok: true, title: 'Sent!', message: 'The content approval request has been sent to leadership.' }
  }
  return { ok: false, status: 400, title: 'Unknown report type', message: 'This link points to a report type this server no longer recognizes.' }
}

// GET /api/reports/my-summary/csv — rep leads as downloadable CSV
router.get('/my-summary/csv', auth, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      `SELECT doctor_name, clinic_name, brand, case_interest, status, estimated_value, intent_level, lead_source, created_at
       FROM leads WHERE assigned_to=$1 AND is_archived=false ORDER BY created_at DESC`,
      [req.user.id]
    )
    const headers = ['Doctor Name', 'Clinic', 'Brand', 'Case Interest', 'Status', 'Value', 'Intent', 'Source', 'Created']
    const csvLines = [
      headers.join(','),
      ...rows.map(r => [
        `"${(r.doctor_name || '').replace(/"/g, '""')}"`,
        `"${(r.clinic_name || '').replace(/"/g, '""')}"`,
        r.brand || '',
        r.case_interest || '',
        r.status || '',
        r.estimated_value || 0,
        r.intent_level || '',
        r.lead_source || '',
        new Date(r.created_at).toLocaleDateString('en-US'),
      ].join(','))
    ]
    const safeName = (req.user.name || req.user.id).replace(/\s+/g, '-')
    res.setHeader('Content-Type', 'text/csv')
    res.setHeader('Content-Disposition', `attachment; filename="my-leads-${safeName}.csv"`)
    res.send(csvLines.join('\n'))
  } catch (err) { next(err) }
})

// GET /api/reports/rep-progress?rep_id=... — a rep's own full Q4
// progress (self by default), or any rep's when the caller is an admin.
// See services/repProgress.js's resolveViewableRepId for the access rule.
router.get('/rep-progress', auth, async (req, res, next) => {
  try {
    const repId = resolveViewableRepId(req.user, req.query.rep_id)
    const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
    const data = await fetchRepQ4Progress(repId, todayStr)
    res.json(data)
  } catch (err) { next(err) }
})

// GET /api/reports/team-comparison — admin: side-by-side rep stats by period
router.get('/team-comparison', auth, requireAdmin, async (req, res, next) => {
  try {
    const { rows: reps } = await db.query(
      "SELECT id, name, email, role FROM users WHERE role IN ('staff','sales_rep') AND active ORDER BY name"
    )
    const now = new Date()

    const weekStart = (() => {
      const d = new Date(now)
      const day = d.getDay()
      d.setDate(d.getDate() - (day === 0 ? 6 : day - 1))
      d.setHours(0, 0, 0, 0)
      return d
    })()
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)
    const quarterStart = new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1)
    const yearStart = new Date(now.getFullYear(), 0, 1)

    // cases has no assigned_to of its own (see import-evident's comment in
    // cases.js), so a rep's cases are found via their clients' doctor_name,
    // same join used everywhere else a rep's case data is derived from
    // clients. cases_count/sales_value are scoped to the same `start` as the
    // lead stats so switching the week/month/quarter tab moves every column
    // together — this is what makes the daily/MTD Evident bookings we key in
    // show up correctly under "Week" the same day they're entered.
    const getStats = async (repId, start) => {
      const [{ rows: [l] }, { rows: [c] }] = await Promise.all([
        db.query(
          `SELECT
            COUNT(*) AS leads_assigned,
            COUNT(*) FILTER (WHERE status='Won') AS leads_won,
            COUNT(*) FILTER (WHERE status IN ('Proposal','Won')) AS proposals_sent,
            COUNT(*) FILTER (WHERE status IN ('Contacted','Proposal','Won')) AS leads_contacted
           FROM leads WHERE assigned_to=$1 AND created_at >= $2`,
          [repId, start]
        ),
        db.query(
          `SELECT COUNT(*) AS cases_count, COALESCE(SUM(c.value), 0) AS sales_value
           FROM cases c JOIN clients cl ON cl.doctor_name = c.client_name
           WHERE cl.assigned_to=$1 AND c.created_at >= $2`,
          [repId, start]
        ),
      ])
      const total = Number(l.leads_assigned)
      const won = Number(l.leads_won)
      return {
        leads_assigned: total,
        leads_won: won,
        proposals_sent: Number(l.proposals_sent),
        leads_contacted: Number(l.leads_contacted),
        conversion_rate: total > 0 ? Math.round(won / total * 100) : 0,
        cases_count: Number(c.cases_count),
        sales_value: Number(c.sales_value),
      }
    }

    // Book size (client roster) isn't a period-scoped metric — a rep's
    // headcount of doctors doesn't reset weekly/monthly like bookings do —
    // so it's computed once and shown regardless of which tab is selected.
    const getBook = async (repId) => {
      const { rows: [r] } = await db.query(
        `SELECT COUNT(*) AS clients_count FROM clients WHERE assigned_to=$1`,
        [repId]
      )
      return { clients_count: Number(r.clients_count) }
    }

    const result = await Promise.all(reps.map(async (rep) => {
      const [week, month, quarter, year, book] = await Promise.all([
        getStats(rep.id, weekStart),
        getStats(rep.id, monthStart),
        getStats(rep.id, quarterStart),
        getStats(rep.id, yearStart),
        getBook(rep.id),
      ])
      return { rep, week, month, quarter, year, ...book }
    }))

    res.json(result)
  } catch (err) { next(err) }
})

// GET /api/reports/rep/:id/activities — admin-only, Rep Detail page's
// merged activity feed. `activities.entity_id` is polymorphic (lead,
// client, or case row depending on entity_type — see v3-migration.sql),
// so "this rep's activity" has to be assembled as a UNION across all three
// ownership paths rather than one join: leads/clients are owned directly
// via assigned_to, cases via the same clients.doctor_name = cases.client_name
// bridge used everywhere else a case's rep has to be derived.
router.get('/rep/:id/activities', auth, requireAdmin, async (req, res, next) => {
  try {
    const { id } = req.params
    const { rows } = await db.query(
      `SELECT a.id, a.entity_type, a.entity_id, a.type, a.description, a.created_at, u.name AS created_by_name
       FROM activities a
       JOIN leads l ON a.entity_type='lead' AND a.entity_id=l.id
       LEFT JOIN users u ON u.id = a.created_by
       WHERE l.assigned_to = $1
       UNION ALL
       SELECT a.id, a.entity_type, a.entity_id, a.type, a.description, a.created_at, u.name AS created_by_name
       FROM activities a
       JOIN clients c ON a.entity_type='client' AND a.entity_id=c.id
       LEFT JOIN users u ON u.id = a.created_by
       WHERE c.assigned_to = $1
       UNION ALL
       SELECT a.id, a.entity_type, a.entity_id, a.type, a.description, a.created_at, u.name AS created_by_name
       FROM activities a
       JOIN cases ca ON a.entity_type='case' AND a.entity_id=ca.id
       JOIN clients c2 ON c2.doctor_name = ca.client_name
       LEFT JOIN users u ON u.id = a.created_by
       WHERE c2.assigned_to = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [id]
    )
    res.json(rows)
  } catch (err) { next(err) }
})

// GET /api/reports/import-history
router.get('/import-history', auth, requireAdmin, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      `SELECT ih.*, u.name AS imported_by_name
       FROM import_history ih
       LEFT JOIN users u ON u.id = ih.imported_by
       ORDER BY ih.created_at DESC`
    )
    res.json(rows)
  } catch (err) { next(err) }
})

module.exports = router
