# Scheduled jobs: cron-job.org timers

Since 2026-11-03 the daily report jobs are started by **cron-job.org** (the user's own free account). It replaced self-hosted n8n when the VPS was shut down; the files in `n8n/` are no longer used.

cron-job.org only **starts** the jobs on time. All the report logic stays on the server (`aim-crm-backend` on Render), so cron-job.org holds no Gmail access and no report code.

All timers: Monday to Friday, time zone **America/New_York**, notifications on for "execution fails" and "cronjob disabled automatically". Timers 2 to 13 are `POST` with one header, `x-cron-secret`, set to the `CRON_SECRET` from Render.

| # | Title | When (New York) | Calls | What it does |
|---|---|---|---|---|
| 1 | AIM · Keep server awake | every 10 min, 5:00 to 10:50 | `GET /health` | Keeps the free Render instance awake through the report window (cron-job.org gives up after 30 s; a cold start can take longer). |
| 2 | AIM · 5:30 Evident email check | 5:30 | `POST /api/cron/evident-email-check?alert=true` | Checks the Evident emails for the last business day arrived; the server emails the approver if any are missing. |
| 3 | AIM · 6:00 Leadership preview | 6:00 | `POST /api/cron/evident-report` | Leadership Dashboard preview to the approver. |
| 4 | AIM · 7:00 Leadership send | 7:00 | `POST /api/cron/evident-report-send` | Automatic send to leadership (unless held, already sent, or the figures are unusable). |
| 5 | AIM · 7:00 CRM sync | 7:00 | `POST /api/cron/evident-crm-sync` | Evident to CRM case sync (`services/evidentCaseSync.js`) from the four "- AIM CRM" reports, catching up every day not yet applied. A dry run emailed to the approver unless `EVIDENT_CASE_SYNC_APPLY` = `true` on Render; once applying, it emails the approver only when the CRM and Evident disagree. After a real sync it also emails doctors, if `CASE_STATUS_EMAILS_ENABLED` = `true`: first each website pickup/scan request's newly entered cases with their tracking link and code (`services/caseTrackingRequests.js`), then status changes (`services/caseStatusEmails.js`); with that off, "Test run" never emails anyone else. |
| 6 | AIM · 8:00 Rep report previews | 8:00 | `POST /api/cron/sales-rep-daily-report` | Rep report previews to the approver. |
| 7 | AIM · 9:00 Rep report auto-send | 9:00 | `POST /api/cron/sales-rep-daily-report-send` | Automatic send of each rep's report. Does nothing unless `SALES_REP_REPORT_AUTO_SEND` = `true` on Render. |
| 8 | AIM · WhatsApp post tries | 6:15 to 9:45, every 30 min | `POST /api/cron/whatsapp-post` | WhatsApp progress picture to nadinekate.d.limjoco@gmail.com, once the day's figures are in. |
| 9 | AIM · WhatsApp post final try | 10:15 | `POST /api/cron/whatsapp-post?final=true` | Last try; alerts the approver if the figures never came. |
| 10 | AIM Booked & WIP to Melanie (6 AM Manila) | 6:00 and 6:15 AM **Manila**, Tue to Sat (this timer's time zone is Asia/Manila) | `POST /api/cron/booked-wip-summary` | Booked Cases & WIP table (`jobs/bookedWipSummary.js`) to melairom@gmail.com, bcc media@. Covers the last New York business day (that day's Evident emails come later, around 8 PM New York). Sends once per report day; 6:15 only retries. If the figures are missing it sends nothing and emails the approver. To stop it, disable this timer. |
| 11 | AIM · Yoel's doctors follow-up to Ben (Mon/Wed/Fri 7:30) | 7:30, **Monday, Wednesday, Friday** only | `POST /api/cron/yoel-doctor-followup` | Ben's follow-up on Yoel Klein's doctors (`jobs/yoelDoctorFollowup.js`): which booked a case this month (month to date), which did not, which never have. To ben@, cc yoel@ and execassistant@, bcc media@. Yoel's doctors are the CRM clients assigned to him. Sends once per day; if he has no doctors, or the send fails, it emails the approver instead. Cloned from timer 6 (job 9037199). |
| 12 | AIM · 2:45 PM CRM midday update | 2:45 PM, Monday to Friday (the 1 PM Central email arrived at 2:12 PM New York on day one) | `POST /api/cron/evident-midday-sync` | Second case update of the day (`jobs/evidentMiddaySync.js`): status changes and new cases from "Open Cases (Midday) - AIM CRM", a separate copy of Open Cases that Evident sends at 1 PM Central (the existing reports are unchanged). No closures or billing (the 7:00 sync does those). Waits if the 7:00 sync hasn't applied every earlier day. Then the doctors' tracking/status emails if `CASE_STATUS_EMAILS_ENABLED`. Does nothing unless `EVIDENT_MIDDAY_SYNC_ENABLED` = `true`. Wakes the server itself (outside the keep-awake hours). |
| 13 | AIM · Frederick's leads report (Mon/Wed/Fri 7:30) | 7:30, **Monday, Wednesday, Friday** only | `POST /api/cron/frederick-leads-report` | Frederick's own report (`jobs/frederickLeadsReport.js`): all his CRM leads and doctors, and which are sending cases this month. To frederick@, bcc media@. Sends nothing until he has a lead or doctor in the CRM. Preview to the approver only: `POST /api/reports/frederick-leads/preview` (admin). Created 2026-12-15 as a clone of timer 11. Approved by Elizabeth 2026-12-15. To put it on hold, set `APPROVED` in the job file to `false`. |

## Not a cron-job.org timer: the GNYDM contact owner emails

One direct email per weekday, about 9 AM New York, to Usher, Yoel (Melanie CC'd) and Stephen about their own show contacts. Frederick is on the running list but gets no daily email (user, 2026-12-16; `daily: false` in the script). The timer, the running list ("Contact Owner List" tab) and the email text live in the Google Sheet "GNYDM2026 Leads by Origin" (`docs/gnydm-owner-emails-apps-script.gs`). The sheet calls `POST /api/cron/contact-owner-email`, and the CRM sends from its own address with replies going to media@. Recipients, Melanie's CC on Yoel's and the BCC to execassistant@ and media@ are fixed in `services/contactOwnerEmail.js`. Each owner gets at most one a day, and none once nobody is left to follow up. A contact stays in the email after a call, until it is closed in the tracker (Won, Not interested) or in the list.

- **Setup:** set `CONTACT_OWNER_EMAIL_SECRET` on Render and the same value as the script property `OWNER_EMAIL_SECRET` in the sheet. Never use `CRON_SECRET` there: people who can edit the sheet can read it. Then run `ownerSetUpList`, `ownerPreview` (media@ only) and `ownerTurnOn`.
- **To stop it:** run `ownerTurnOff` in the sheet's script, or remove `CONTACT_OWNER_EMAIL_SECRET` from Render.

## Things to know

- **Nothing sends twice.** Each job records one run per Eastern day in `cron_job_runs`, so the built-in node-cron (still on as a backup) and cron-job.org can both fire. A run started by cron-job.org has `source = 'external'`; one started by node-cron has `source = 'cron'`.
- **30-second timeout.** The job endpoints answer 202 right away and work in the background, so they finish well inside it. The 5:30 email check answers only when done and can exceed 30 s; cron-job.org then reports a failure, but the server still finishes the check and still sends its own missing-emails alert.
- **Failure emails** from cron-job.org replace n8n's old error-alert workflow. `POST /api/cron/n8n-error` is now unused.
- **Never "Test run"** timers 2 to 13: they send real emails. Timer 1 is safe to test.
- **Changing `CRON_SECRET`:** update it on Render, then update the header value on timers 2 to 13 one by one. Cloned timers hold their own copy. Do it outside 6 PM to midnight Manila (5 to 11 AM New York), when reports are in flight.
- Evident sends nothing on holidays, so the 5:30 check reports emails missing then. Expected.
