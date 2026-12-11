const path = require('path')
const express = require('express')
const cors = require('cors')
const errorHandler = require('./middleware/errorHandler')

const authRoutes = require('./routes/auth')
const leadRoutes = require('./routes/leads')
const repRoutes = require('./routes/rep')
const clientRoutes = require('./routes/clients')
const caseRoutes = require('./routes/cases')
const alertRoutes = require('./routes/alerts')
const automationRoutes = require('./routes/automations')
const reportRoutes = require('./routes/reports')
const intakeRoutes = require('./routes/intake')
const webLeadRoutes = require('./routes/webLeads')
const trackCaseRoutes = require('./routes/trackCase')
const scanSubmissionRoutes = require('./routes/scanSubmission')
const verifyEmailRoutes = require('./routes/verifyEmail')
const implantIntakeRoutes = require('./routes/implantIntake')
const officeVisitsRoutes = require('./routes/officeVisits')
const partnerMeetingsRoutes = require('./routes/partnerMeetings')
const officeVisitsAdminRoutes = require('./routes/officeVisitsAdmin')
const newsletterRoutes = require('./routes/newsletter')
const userRoutes = require('./routes/users')
const clinicRoutes = require('./routes/clinics')
const activityRoutes = require('./routes/activities')
const taskRoutes = require('./routes/tasks')
const emailTemplateRoutes = require('./routes/emailTemplates')
const reportScheduleRoutes = require('./routes/reportSchedules')
const weeklyFocusRoutes = require('./routes/weeklyFocus')
const goalsRoutes = require('./routes/goals')
const feedbackRoutes = require('./routes/feedback')
const trainingRoutes = require('./routes/training')
const contentApprovalsRoutes = require('./routes/contentApprovals')
const contentApprovalDecisionsRoutes = require('./routes/contentApprovalDecisions')
const workflowRoutes = require('./routes/workflows')
const dashboardLayoutRoutes = require('./routes/dashboardLayout')

const app = express()

// Serves the Kings Highway logo at BACKEND_URL/brand/kh-dental-logo.png —
// email clients need a public image URL for the KH-branded pickup emails
// (see services/email.js's PICKUP_BRANDS), so it's hosted here rather than
// hotlinked from khdentallab.com's WordPress media library.
app.use('/brand', express.static(path.join(__dirname, '../public/brand')))

// Render sits behind a reverse proxy; without this, req.ip returns the
// proxy's address for every request, which would break the web-leads
// rate limiter (every client would look like the same IP).
app.set('trust proxy', 1)

// Mounted before the global CORS policy below, and fully self-contained
// (own cors() + express.json() inside webLeads.js). cors() answers OPTIONS
// preflight requests by ending the response directly rather than calling
// next(), so if this were mounted after the global cors() below, that
// restrictive policy (CRM-frontend-only) would answer every preflight for
// this path first and this route's own permissive cors() would never run —
// silently breaking it for any browser origin other than the CRM frontend.
app.use('/api/web-leads', webLeadRoutes) // public — marketing website Contact/Scanner forms
app.use('/api/implant-intake', implantIntakeRoutes) // public — Implant Case Intake Protocol submissions
app.use('/api/newsletter', newsletterRoutes) // public — website newsletter popup + footer/blog CTA
app.use('/api/track-case', trackCaseRoutes) // public — marketing website's "Track Your Case" lookup
app.use('/api/scan-submission', scanSubmissionRoutes) // public — "Submit a Scanned Case" file uploads
app.use('/api/verify-email', verifyEmailRoutes) // public — first-time-email gate for Schedule Pickup / Submit a Scanned Case
app.use('/api/office-visits', officeVisitsRoutes) // public — Office Visit request form + approve/suggest-time confirm links
app.use('/api/partner-meetings', partnerMeetingsRoutes) // public — partner meeting request form + Ben's approve / call-first links
app.use('/api/growth-audit', require('./routes/growthAudit')) // public: website Growth Audit assessment (/partner), emails the report
app.use('/api/event-signups', require('./routes/eventSignups')) // public: trade-show sign-ups (aimdentallab.com/gnydm booth QR + staff tablet)
app.use('/api/event-redemptions', require('./routes/eventRedemptions')) // public: scratch-card offer registration (aimdentallab.com/gnydm/redeem)
app.use('/api/job-applications', require('./routes/jobApplications')) // public: website careers Apply form, emails the hiring contact

// FRONTEND_URL supports a comma-separated list so both the stable Vercel
// domain and a custom domain can be allowed at once (e.g. while DNS for a
// custom domain is still being set up).
const allowedOrigins = (process.env.FRONTEND_URL || '*').split(',').map((o) => o.trim())
app.use(cors({
  origin: allowedOrigins.includes('*') ? '*' : allowedOrigins,
  credentials: true,
}))
app.use(express.json({ limit: '5mb' }))
app.use('/api/office-visits-admin', officeVisitsAdminRoutes)
app.use('/api/cron', require('./routes/cron')) // secret-protected trigger for the daily jobs (external timer)
app.use('/api/report-hold', require('./routes/reportHold')) // signed "hold today's send" link from the daily preview email
// Only needed by the plain HTML <form method="POST"> on the report-approval
// confirmation page (routes/reports.js's POST /approve) — a real browser
// form submit, not fetch/XHR, so it can't send JSON.
app.use(express.urlencoded({ extended: true }))

app.get('/health', (req, res) => res.json({ status: 'ok' }))

app.use('/api/auth',            authRoutes)
app.use('/api/content-approval-decisions', contentApprovalDecisionsRoutes)
app.use('/api/dashboard',       reportRoutes)
app.use('/api/leads',           intakeRoutes)   // public capture — before auth-gated leads
app.use('/api/leads',           leadRoutes)
app.use('/api/rep',             repRoutes)      // sales rep app
app.use('/api/clients',         clientRoutes)
app.use('/api/cases',           caseRoutes)
app.use('/api/clinics',         clinicRoutes)
app.use('/api/activities',      activityRoutes)
app.use('/api/tasks',           taskRoutes)
app.use('/api/email-templates', emailTemplateRoutes)
app.use('/api/alerts',          alertRoutes)
app.use('/api/automations',     automationRoutes)
app.use('/api/reports',         reportRoutes)
app.use('/api/users',            userRoutes)
app.use('/api/report-schedules', reportScheduleRoutes)
app.use('/api/weekly-focus', weeklyFocusRoutes)
app.use('/api/goals',        goalsRoutes)
app.use('/api/feedback',     feedbackRoutes)
app.use('/api/training',     trainingRoutes)
app.use('/api/content-approvals', contentApprovalsRoutes)
app.use('/api/workflows',    workflowRoutes)
app.use('/api/dashboard-layout', dashboardLayoutRoutes)

app.use(errorHandler)

module.exports = app
