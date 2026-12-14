# Sales Rep App: design

Date: 2026-12-12. Status: draft, waiting for the owner's approval.

## Why

The sales reps don't use the CRM because it has too many features for them. The owner wants a small app with only what a rep needs, used mostly on a phone between visits, so that recording a lead and checking on doctors is quicker than not doing it.

It also closes the loop between a rep's lead and the doctor's Evident account. Each new lead gets the account number it will have in Evident, so cases booked under that number show up on the lead automatically.

## Who

Every user with role `sales_rep`: William Alexander, Frederick Zareh and Yoel Klein (owner 2026-12-12: James Delaney switched off, his sign-in blocked and his 1,595 leads and 55 doctors left unassigned; TEST ACCOUNT deleted). From now on they see only the rep app, on phone and computer alike. Admins keep the full CRM and dashboard. Melanie Rom (`staff`) is left out of this design (owner, 2026-12-12: "remove melanie"); her separate Booked & WIP email report is unaffected.

## Goals

1. Add a lead with notes. Its Evident account number fills in automatically from the rep's own series.
2. Update a lead's status.
3. See all their leads, and which have booked cases.
4. See each doctor's cases and where each case is.
5. See booked and billed sales for any date range.
6. See progress against their target.
7. Download reports with filters.
8. View or download a doctor's billing summary, and request an official invoice copy for a doctor.
9. Send feedback or a bug report.

## Non-goals

- The rep app never shows the full CRM, dashboards, automations, pickups, clinics, tasks or other reps' data.
- The app never writes anything to Evident and never sends anything to doctors. Invoice copies go through media@.
- No App Store or Google Play app. It's the existing web app, which reps can add to their home screen.

## Anti-goals (failure even if it works)

- It becomes another busy screen. Every view must stay as small as the list above.
- A rep's sales figures disagree with their daily report email without explanation.
- A doctor receives a CRM-made document that looks like an invoice but doesn't match Evident's.
- Marking a lead Won inflates a rep's sales or progress.
- Two reps (or a rep and an existing account) get the same account number.

## Constraints

- One system: built inside the existing Frontend (React/Vite PWA) and Backend (Express, raw SQL). No second site.
- No staging database. Schema changes are SQL migration files applied by hand in Supabase. Backfills need a dry run, a backup and reviewable output, and are tested with one synthetic record (see the owner's standing rules).
- Never change anything in Evident: reports, settings or customers. Evident data reaches the CRM only through the daily emails parsed by `services/evidentCaseSync.js` (07:00 morning sync and 14:45 midday sync).
- Evident only tells the CRM about an account once it books a case; there is no "account created" signal.
- The CRM has only per-case billing (`evident_invoice_days`: case number, invoice date, amount, customer code). Evident's actual invoices (numbers, line items, tax) are not in the CRM.
- Any email a rep triggers goes to media@aimdentallab.com only. Nothing goes to Ben, Elizabeth or doctors without the owner's approval.
- Backend data scoping must use `isScopedRole()` as today. Reps must never read another rep's leads, doctors or sales through the API, not just the UI.
- The owner is handing over the CRM to a successor. Keep it easy to follow: plain code next to the existing patterns.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | A rep-only version inside the current CRM: same address, login and data; reps are routed to it | One system to hand over and no syncing. Needs care so the full CRM never leaks into the rep view. |
| B | A separate small site for reps on the same API | Clean separation, but a second site to host, deploy and maintain after the owner leaves. |
| C | Native App Store / Google Play app | Most app-like, but developer accounts, app review for each update, and much more upkeep for no feature the PWA lacks. |

The owner picked A because there's one system to keep running and hand over.

## What the owner decided

### Layout

Home screen plus five tabs along the bottom (mockup "A", chosen in the browser): **Home, Leads, Doctors, Sales, More**.

- **Home:** this month's sales against the target with a progress bar; billed so far; new doctors; a "Needs you today" list; a big **+ Add a lead** button.
- **Leads:** the rep's leads, searchable, with status filter chips; tap a lead to see details and notes, add a note, and change status.
- **Doctors:** the rep's doctors that have booked, each with their cases and each case's step.
- **Sales:** booked and billed for a chosen date range, total and per doctor; per-doctor billing summary; "Request invoice copy".
- **More:** Reports, Send feedback, sign out.

### Account numbers

- Each rep has their own series after A (Aim) and KH (Kings Highway), per Elizabeth. Elizabeth, 2026-12-15: follow the salesperson set in Evident; every series starts at 101; an account keeps its number when it moves to another rep. **Set: William A3 (Aim), Frederick A5 (Aim, confirmed by the owner), Yoel KH3 (Kings Highway).** Still open: each rep's series for the other brand, and who owns KH3102 (Elizabeth is asking Ben). A lead with no series is saved without a number and media@ is emailed "no account number yet". A2100 has no salesperson, so it's unassigned.
- What Evident shows today (Customer List by salesperson, 2026-12-12): James A41xx (A4101–A4157); William's newest A3101; Yoel's newest KH3101; Frederick none. KH3102 (Dr. Nitika) and A2100 (Dr. Shirley) exist with no salesperson. New series appear to start at x101.
- The rep picks Aim or Kings Highway on the lead; the app assigns the next free number in that rep's series for that brand.
- "Free" means not used in `evident_customers`, `clients.evident_customer_code`, `cases.evident_customer_code`, or any lead. The `evident_customers` copy is from 2026-11-28, so it can miss accounts made since; numbers handed out by the app are the main guard, and a duplicate check runs on save.
- Every new lead, and every old lead that gets a number, is emailed to media@aimdentallab.com so the account can be created in Evident with that number and the rep as salesperson.
- **Old leads** (about 2,900, none with a number): they get a number the first time the rep moves them past "Lead" (owner's option 2). Leads still at "Lead" don't use up numbers.

### Lead statuses and Won

- Statuses stay the CRM's existing ones: Lead, Contacted, Proposal, Pending, Won, Lost.
- A rep may mark a lead Won. It shows as **"Won – waiting for first case"** until Evident's daily reports show a case booked under that lead's account number. Then it's confirmed automatically, and the lead is linked to the doctor's client record (not a duplicate).
- If no case has arrived after a lead is marked Won, the daily sync confirms it whenever the first case does arrive, whether or not the rep marked it Won. A lead with an account number whose first case books is Won.
- Sales and progress count only real booked cases; a Won mark alone counts for nothing.
- A lead "waiting for first case" for 7 days appears in the rep's Needs you today list (owner, 2026-12-12).

### Invoices (owner's option 3)

- Reps can view and download a **billing summary** per doctor: the doctor's billed cases with date and amount for a date range, from `evident_invoice_days`. It's labelled as a summary, not an invoice, and is never sent to doctors by the app.
- **Request invoice copy:** the rep picks a doctor and a date range; the CRM emails media@ with the rep, doctor, account number and dates. Billing then sends the real invoices from Evident or invites the doctor to Evident's customer portal.
- Background: a doctor asked on the website (2026-09-08, "Billing") for a login to download invoices themselves. Evident's portal already offers that (258 of 473 customers set up).

### Feedback

Uses the existing feedback route (`POST /api/feedback`), which stores it and emails admins.

## Proposals the builder can apply (mine, owner may correct)

- **Progress:** exactly what the daily rep report shows, reusing `services/salesRepDailyReport.js` so the app and email never disagree. Monthly sales progress is **billed** (Elizabeth, 2026-10-02: "sales should always use billed"), taken from Evident's per-rep month-to-date emails, against the rep's `goals` row for the month (fallback $30,000). New doctors against the rep's `new_doctors` goal row (fallbacks James 16, William 12; Frederick and Yoel 8 a month, 2 a week). The Home mockup's "booked of $30,000" label is corrected to billed.
- **Needs you today:** leads not contacted in 5+ days, leads "waiting for first case" 7+ days, cases shipped today for their doctors.
- **Reports:** Leads (status, date added, brand), Doctors & cases (doctor, case step, booked date range), Sales (booked and billed, date range, per doctor). Download as PDF (existing `@react-pdf/renderer`) or CSV that opens in Excel.
- **Case steps:** Evident's four steps as already shown on Track Your Case (`services/caseTracking.js`): Received, In Production, Ready to Ship, Shipped.
- **Brand colours:** teal `#06babe`, navy `#207290`, as elsewhere.

## Left to the builder

- Routes, component structure, and how `sales_rep` users are redirected to the rep app (existing `ProtectedRoute`/`AdminRoute` in `Frontend/src/App.jsx`, nav in `Layout.jsx`).
- Schema: a lead's account number (e.g. `leads.evident_customer_code`, unique when set), a Won-pending state, and a table of each rep's series (user, brand, prefix, first number). Migration file in `Backend/scripts/`.
- Where the Won confirmation hooks into `applyEvidentPlan` and how it reuses `services/leadConversion.js` without creating a second client when the sync already made one.
- New rep-scoped endpoints (sales by date range, billing summary, invoice-copy request, next account number), using `isScopedRole()` scoping.
- Tests in `Backend/test/` for the numbering, Won confirmation and scoping.

## Calls I made during the builder check (owner may correct)

- **Whose doctors are whose:** a rep's doctors are the clients assigned to them in the CRM (`clients.assigned_to`), plus leads of theirs that turned Won. This is the same rule the rep pages use today.
- **Which rep a new lead belongs to:** the rep who adds it. Only reps' own leads get account numbers.
- **Lead email to media@:** sent once per lead, immediately when it gets its number, with the rep, account number, brand, doctor, practice, phone, email, address and notes.
- **Switched-off reps:** the `users.role` column only allows admin, staff and sales_rep, so James is still `sales_rep` with a blocked password. The build should add a proper way to switch a rep off (e.g. an `active` flag) and leave switched-off reps out of rep lists, the rep app and the Evident salesperson matching.
- **Rep series setup:** kept in a table that admins can edit on the existing Users page, so a new rep (or the owner's successor) doesn't need a developer.
- **Who's in or out:** anyone with the `sales_rep` role gets the rep app; changing someone's role moves them in or out.
- **Existing 27 Won leads:** left as they are.
- **Sales for a chosen date range:** "This month" shows Evident's per-rep figure, the same as the daily email. Any other range adds up the CRM's case data for the rep's doctors (booked by `cases.booked_on`, billed by `evident_invoice_days.invoice_date`), with a short note that it comes from the CRM and can differ slightly from Evident's own per-rep totals. (Offered to the owner as the recommended option; owner didn't object.)

## Open questions

1. Each rep's series for their other brand. William (A3), Frederick (A5) and Yoel (KH3) are set in migration v43.
