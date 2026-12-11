# Sales Rep App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A small, phone-first app inside the existing CRM that every `sales_rep` sees instead of the full CRM: add leads (with an auto-assigned Evident account number), move them through statuses, see their doctors' cases, booked/billed sales by date range, progress, reports, billing summaries / invoice-copy requests, and feedback.

**Architecture:** New `/api/rep/*` Express routes (raw SQL, scoped to the signed-in rep) plus small pure services that the routes and the Evident sync share. The Evident daily/midday sync confirms "Won" leads when a case books under the lead's account number. The Frontend gets a separate `/rep` route tree with its own bottom-tab shell; `sales_rep` users are routed there and never see the full CRM.

**Tech Stack:** Backend Node/Express (CommonJS), `pg`, `node:test`; Frontend React 18 + Vite PWA, react-router-dom, `@react-pdf/renderer`, Tailwind classes, lucide-react icons.

**Spec:** `Backend/docs/superpowers/specs/2026-12-12-sales-rep-app-design.md`

Two repos: Backend tasks commit in `Backend/`, Frontend tasks in `Frontend/`. Run git from inside each. Another session has uncommitted files in `Backend/` (`buildReport.js`, `evidentReport/index.js`, `labTotals.js`, `reportApproval.js`, `newJobsBooking.test.js`): always commit with explicit paths (`git commit -- <paths>`), never `git add -A`. Push only at Task 15.

## Global Constraints

- Every `sales_rep` user sees only the rep app (phone and computer). Admins keep the full CRM. `staff` (Melanie) is unchanged.
- Lead statuses: exactly `Lead, Contacted, Proposal, Pending, Won, Lost`.
- A rep-marked Won shows as `Won – waiting for first case` until Evident's reports show a case booked under that lead's account number; sales/progress count only real cases.
- "Needs you today": leads not contacted in 5+ days (not Won/Lost), leads waiting for first case 7+ days, cases of the rep's doctors that shipped on the latest synced day.
- New leads get the next number in the rep's series for the chosen brand at creation; old leads get one the first time they move past `Lead`. Leads still at `Lead` never use up numbers.
- Every number assigned triggers one email to `media@aimdentallab.com` (rep, account number, brand, doctor, practice, phone, email, address, notes). The app emails nobody else.
- Account code format: series prefix + 3 digits (`A3` + `101` = `A3101`), numbers 101–999, next = highest used in the series + 1 (never fill gaps). "Used" = `evident_customers.code`, `clients.evident_customer_code`, `cases.evident_customer_code`, `leads.evident_customer_code`.
- Brands: `Aim Dental`, `Kings Highway` (existing values).
- Progress = exactly what the daily rep email shows (`buildDailyReportHtml` / `buildDoctorsOnlyReportHtml`): sales = billed from Evident's per-rep MTD email; doctors-only reps (Frederick, Yoel) have no sales goal.
- Sales range: "this month" totals use Evident's per-rep MTD figure when available; any other range sums CRM data (booked by `cases.booked_on`/`cases.value`, billed by `evident_invoice_days.invoice_date`/`amount`) for the rep's doctors, with the note "From the CRM's case records; may differ slightly from Evident's own per-rep totals."
- Billing summary is labelled "Billing summary (not an invoice)" and is never emailed to doctors.
- Case steps shown: Evident's four, `Case Received, In Production, Ready to Ship, Shipped` (from `services/caseTracking.js`).
- A rep's doctors = `clients.assigned_to = rep`. Case ↔ doctor link = `cases.client_name = clients.doctor_name`.
- Never write to Evident. No new Evident reports.
- Use `isScopedRole()`-style scoping in every rep route; a rep can never read another rep's data by id.
- Brand colours: teal `#06babe`, navy `#207290`.
- No staging DB: migrations are additive SQL files in `Backend/scripts/`; prod testing only with one synthetic record (owner's standing rule).

## Review Focus

1. Two leads saved at the same moment in the same series must not get the same number → advisory lock + unique index; Task 2 tests the retry on a unique-violation.
2. An admin marking a numbered lead Won in the full CRM must not create a client (the sync creates it when the case books) → Task 3 tests `convertLeadToClient` on a numbered lead.
3. A case books under a lead's code but no single CRM doctor holds that code → the lead stays waiting and the code is reported, never guessed → Task 4 test.
4. Evident's MTD email unavailable → progress/sales show "—", never `0` → Task 5 test passes `null` through.
5. A rep requests another rep's doctor, cases, billing or lead by id → 404 → Task 6/7 route tests.

---

### Task 1: Migration v43

**Files:**
- Create: `Backend/scripts/v43-sales-rep-app-migration.sql`

**Interfaces:**
- Produces: `leads.evident_customer_code text` (unique when not null), `leads.won_marked_at timestamptz`, `leads.won_confirmed_at timestamptz`, `leads.address text` (leads have no address column today); table `rep_account_series(id uuid pk default gen_random_uuid(), user_id uuid not null references users(id) on delete cascade, brand text not null check (brand in ('Aim Dental','Kings Highway')), prefix text not null unique, first_number int not null default 101, created_at timestamptz default now(), unique(user_id, brand))`; `users.active boolean not null default true`.

- [ ] **Step 1: Write the migration** with `IF NOT EXISTS` guards; `CREATE UNIQUE INDEX IF NOT EXISTS leads_evident_customer_code_uniq ON leads (evident_customer_code) WHERE evident_customer_code IS NOT NULL`; end with `UPDATE users SET active = false WHERE email = 'james@aimdentallab.com';`. No series rows (waiting on Elizabeth).
- [ ] **Step 2: Check it parses** against prod in a rolled-back transaction: `BEGIN; \i …; ROLLBACK;` via the session-port runner (port 5432). Expected: no error.
- [ ] **Step 3: Commit** `git commit -m "Sales rep app: migration v43" -- scripts/v43-sales-rep-app-migration.sql`

### Task 2: Account numbers

**Files:**
- Create: `Backend/src/services/accountNumbers.js`
- Test: `Backend/test/accountNumbers.test.js`

**Interfaces:**
- Consumes: Task 1 schema.
- Produces: `nextNumberInSeries(prefix: string, firstNumber: number, usedCodes: string[]) -> string`; `assignAccountNumber(q, leadId: string) -> Promise<{ code: string|null, reason: 'assigned'|'already'|'no-series'|'no-rep' }>` (q = a client inside an open transaction).

- [ ] **Step 1: Failing tests**

```js
assert.equal(nextNumberInSeries('A3', 101, []), 'A3101')
assert.equal(nextNumberInSeries('A3', 101, ['A3101', 'A3105', 'A3000', 'A31015', 'KH3102']), 'A3106') // gaps not filled; other series/oddities ignored
assert.equal(nextNumberInSeries('KH3', 101, ['KH3101', 'KH3102']), 'KH3103')
assert.equal(nextNumberInSeries('A4', 101, ['A4161']), 'A4162')
assert.throws(() => nextNumberInSeries('A3', 101, ['A3999']), /series A3 is full/)
// assignAccountNumber with a fake q:
// - lead already has a code -> { code: 'A3101', reason: 'already' }, no UPDATE issued
// - no series row for (assigned_to, brand) -> { code: null, reason: 'no-series' }
// - lead with assigned_to null -> { code: null, reason: 'no-rep' }
// - happy path issues `SELECT pg_advisory_xact_lock(hashtext($1))` with the prefix before reading used codes, then UPDATE leads ... RETURNING
// - first UPDATE throws { code: '23505' } -> re-reads used codes and succeeds once with the next number
```

- [ ] **Step 2: Run** `node --test test/accountNumbers.test.js` → FAIL (module missing).
- [ ] **Step 3: Implement.** Match codes with `^<prefix>(\d{3})$`, ignore numbers below `firstNumber`. Used codes come from one `UNION` query over the four sources filtered by `LIKE prefix || '%'`. Retry once on `23505` inside a `SAVEPOINT`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `-- src/services/accountNumbers.js test/accountNumbers.test.js`

### Task 3: Rep leads API

**Files:**
- Create: `Backend/src/services/repLeads.js`, `Backend/src/routes/rep.js`, `Backend/src/middleware/repScope.js`
- Modify: `Backend/src/app.js` (mount `app.use('/api/rep', require('./routes/rep'))` next to `/api/leads`), `Backend/src/services/leadConversion.js`
- Test: `Backend/test/repLeads.test.js`, `Backend/test/repRoute.test.js`

**Interfaces:**
- Consumes: `assignAccountNumber` (Task 2), `sendEmail({ to, subject, html })` from `services/email.js`.
- Produces:
  - `repScope` middleware: `sales_rep` → `req.repId = req.user.id`; `admin` → `req.repId = req.query.rep_id` (400 `rep_id is required` if missing); any other role → 403.
  - `REP_LEAD_STATUSES`, `leadDisplayStatus(lead) -> string`, `needsAccountNumber(nextStatus: string, code: string|null) -> boolean`, `newLeadEmail({ lead, repName }) -> { subject, html }`, `notifyNumberAssigned(lead, repName) -> Promise<void>` (sends to `media@aimdentallab.com`, logs and swallows send errors).
  - `GET /api/rep/leads?status=&search=` → `[{ id, doctor_name, clinic_name, brand, phone, email, address, status, display_status, evident_customer_code, last_contacted_at, won_marked_at, won_confirmed_at, converted_to_client_id }]` (includes converted leads; excludes archived).
  - `POST /api/rep/leads` body `{ doctor_name, clinic_name, brand, phone, email, address, notes }` → 201 lead (with `evident_customer_code` or null).
  - `PUT /api/rep/leads/:id/status` body `{ status }` → updated lead.
  - Notes and history reuse existing `POST /api/leads/:id/notes` and `GET /api/leads/:id/activities` (already rep-scoped).

- [ ] **Step 1: Failing unit tests** (`repLeads.test.js`):

```js
assert.equal(leadDisplayStatus({ status: 'Won', won_confirmed_at: null }), 'Won – waiting for first case')
assert.equal(leadDisplayStatus({ status: 'Won', won_confirmed_at: '2026-12-14' }), 'Won')
assert.equal(leadDisplayStatus({ status: 'Contacted' }), 'Contacted')
assert.equal(needsAccountNumber('Lead', null), false)
assert.equal(needsAccountNumber('Contacted', null), true)
assert.equal(needsAccountNumber('Contacted', 'A3101'), false)
const { subject, html } = newLeadEmail({ lead: { doctor_name: 'Dr. Test', clinic_name: 'Test Dental', brand: 'Aim Dental', evident_customer_code: 'A3102', phone: '718', email: 't@x.com', address: '1 Main', notes: 'a <b>' }, repName: 'William Alexander' })
assert.equal(subject, 'New lead for Evident: A3102 Dr. Test (William Alexander)')
assert.match(html, /a &lt;b&gt;/) // escaped
// convertLeadToClient on a lead with evident_customer_code: no INSERT INTO clients; sets status='Won', won_marked_at=NOW(); returns { pending: true }
```

- [ ] **Step 2: Failing route tests** (`repRoute.test.js`, db stubbed via `require.cache` like `test/eventSignupsRoute.test.js`, tokens signed with `jsonwebtoken` and a test `JWT_SECRET`):
  - `staff` token → 403; admin without `rep_id` → 400.
  - `POST /leads` without `doctor_name` → 400; with brand not in the two brands → 400; success → 201, the INSERT's `assigned_to` param is the rep's id, `assignAccountNumber` called in the same transaction, one email to `media@aimdentallab.com` only when a code was assigned.
  - `PUT /leads/:id/status` with `Maybe` → 400; for a lead of another rep → 404; `Won` → sets `won_marked_at`, does not call `convertLeadToClient`; `Lead`→`Contacted` on an unnumbered lead → assigns a number and emails.
- [ ] **Step 3: Run both** → FAIL.
- [ ] **Step 4: Implement.** Create and status change run in one transaction (`db.connect()`), email after `COMMIT`. Status change logs an `activities` row (`status_change`, "Status changed to X") like `routes/leads.js` does, and sets `last_contacted_at = NOW()` when leaving `Lead`. In `convertLeadToClient`, return early for numbered leads as tested.
- [ ] **Step 5: Run** → PASS; run the full suite `node --test test/*.test.js` → all pass.
- [ ] **Step 6: Commit** `-- src/services/repLeads.js src/routes/rep.js src/middleware/repScope.js src/app.js src/services/leadConversion.js test/repLeads.test.js test/repRoute.test.js`

### Task 4: Confirm Won when the first case books

**Files:**
- Modify: `Backend/src/services/repLeads.js`, `Backend/src/services/evidentCaseSync.js` (inside `applyEvidentPlan`, after the "Doctors with no rep" loop, before billing)
- Test: `Backend/test/repLeads.test.js`

**Interfaces:**
- Produces: `confirmWonLeads(q, codes: string[]) -> Promise<{ confirmed: Array<{ leadId, clientId, code }>, unmatched: string[] }>`; `applyEvidentPlan` output gains `confirmedLeads: string[]` (`"A3101 Dr. X"`) and `unmatchedLeadCodes: string[]`.

- [ ] **Step 1: Failing tests** with a fake q:
  - lead `{ code 'A3101', converted_to_client_id null }` and exactly one non-placeholder client holding `A3101` → lead gets `status='Won'`, `won_confirmed_at`, `converted_to_client_id`; client gets `assigned_to` (only if null), `original_lead_id` (only if null), blank `phone`/`email`/`address` filled from the lead; two `activities` rows; result `confirmed` has it.
  - same, but the lead was never marked Won (status `Proposal`) → still confirmed.
  - two clients hold the code, one name-matches the lead → that one; none name-match → `unmatched: ['A3101']`, lead untouched.
  - no client holds the code → `unmatched`.
  - lead already converted → skipped.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** and call it in `applyEvidentPlan` with the distinct `r.code` values of `plan.upserts` (non-empty, not placeholder/test accounts), using the transaction client.
- [ ] **Step 4: Run** `node --test test/repLeads.test.js test/evidentCaseSync.test.js test/evidentMiddaySync.test.js` → PASS.
- [ ] **Step 5: Commit** `-- src/services/repLeads.js src/services/evidentCaseSync.js test/repLeads.test.js`

### Task 5: Home: progress and "Needs you today"

**Files:**
- Modify: `Backend/src/services/salesRepDailyReport.js` (extract, then use it in `buildDailyReportHtml` and `buildDoctorsOnlyReportHtml`), `Backend/src/routes/rep.js`
- Create: `Backend/src/services/repHome.js`
- Test: `Backend/test/repHome.test.js`

**Interfaces:**
- Produces: `computeRepMonthProgress(repEmail: string, dateStr: string) -> Promise<{ salesGoal: { target, current_value, progress_pct }|null, doctorsGoal: { target, current_value, progress_pct }|null }>` (exported); `buildNeedsYou({ staleLeads, waitingWon, shipped }) -> Array<{ kind: 'follow-up'|'waiting-first-case'|'shipped', text: string, leadId?: string, clientId?: string }>`; `GET /api/rep/home` → `{ today, progress, billedThisMonth: number|null, newDoctorsThisMonth: number|null, needsYou }`.

- [ ] **Step 1: Failing tests:**

```js
const items = buildNeedsYou({
  staleLeads: [{ id: 'l1', doctor_name: 'Dr. Patel', days: 5 }],
  waitingWon: [{ id: 'l2', doctor_name: 'Dr. Kim', days: 8 }],
  shipped: [{ client_id: 'c1', doctor_name: 'Dr. Lee', count: 2 }],
})
assert.deepEqual(items.map((i) => i.text), [
  'Dr. Patel: follow up (5 days since last contact)',
  'Dr. Kim: marked Won 8 days ago, no case yet',
  'Dr. Lee: 2 cases shipped',
])
// computeRepMonthProgress with stubbed deps: Evident MTD null -> salesGoal null (not 0); doctors-only rep -> salesGoal null, doctorsGoal from doctorsOnlyCounts
```

- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** `computeRepMonthProgress` is the exact goal logic both builders use today (lines 753–760 and 784–788); the builders then call it so they can't drift. Route SQL: stale = `status NOT IN ('Won','Lost') AND last_contacted_at < NOW() - interval '5 days'`; waiting = `status='Won' AND won_confirmed_at IS NULL AND won_marked_at < NOW() - interval '7 days'`; shipped = `case_status_events.to_status='Sent' AND status_date = (SELECT MAX(status_date) FROM case_status_events)` for the rep's doctors. Date via `todayEt()`.
- [ ] **Step 4: Run** `node --test test/repHome.test.js test/salesRepDailyReport/*.test.js test/repProgress.test.js` → PASS.
- [ ] **Step 5: Commit** `-- src/services/salesRepDailyReport.js src/services/repHome.js src/routes/rep.js test/repHome.test.js`

### Task 6: Doctors and cases

**Files:**
- Modify: `Backend/src/services/caseTracking.js`, `Backend/src/routes/rep.js`
- Test: `Backend/test/caseTracking.test.js`, `Backend/test/repRoute.test.js`

**Interfaces:**
- Produces: `publicStep(evidentStatus: string|null, crmStatus: string|null) -> string|null` (exported from `caseTracking.js`, using its `STATUS_TO_PUBLIC` then `CRM_STATUS_TO_PUBLIC`); `GET /api/rep/doctors` → `[{ id, doctor_name, clinic_name, brand, evident_customer_code, phone, email, open_cases, last_booked_on }]`; `GET /api/rep/doctors/:id/cases` → `[{ id, evident_case_number, patient, product, booked_on, ship_date, value, billed_value, step, on_hold }]`, newest first.

- [ ] **Step 1: Failing tests:** `publicStep('Arrived', null) === 'In Production'`, `publicStep('Sent', null) === 'Shipped'`, `publicStep(null, 'Ready for Dispatch') === 'Ready to Ship'`, `publicStep('Held', null) === 'In Production'`; route: `/doctors/:id/cases` for a client assigned to another rep → 404.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** (`on_hold` = `evident_status === 'Held'`). **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `-- src/services/caseTracking.js src/routes/rep.js test/caseTracking.test.js test/repRoute.test.js`

### Task 7: Sales, billing summary, invoice-copy request

**Files:**
- Create: `Backend/src/services/repSales.js`
- Modify: `Backend/src/routes/rep.js`
- Test: `Backend/test/repSales.test.js`, `Backend/test/repRoute.test.js`

**Interfaces:**
- Consumes: `evidentMtdForRep(repEmail, dateStr, kind)` from `salesRepDailyReport.js`.
- Produces:
  - `resolveRange(from: string, to: string, today: string) -> { from, to, isThisMonth: boolean }`, throws `{ status: 400 }` for bad format, `from > to`, or a span over 366 days. `isThisMonth` = `from` is the 1st of today's month and `to` is today.
  - `summarizeByDoctor(rows: { doctor_name, amount }[]) -> { total: number, byDoctor: { doctor_name, amount }[] }` (2 dp, sorted by amount desc).
  - `GET /api/rep/sales?from=&to=` → `{ from, to, booked: { total, byDoctor, source }, billed: { total, byDoctor, source }, note }`; `source` is `'evident'` only for this-month totals from the MTD email (per-doctor rows always CRM), else `'crm'`; `note` = the Global Constraints sentence when any source is `'crm'`.
  - `GET /api/rep/doctors/:id/billing?from=&to=` → `{ doctor, from, to, rows: [{ evident_case_number, patient, invoice_date, amount }], total, label: 'Billing summary (not an invoice)' }`.
  - `POST /api/rep/invoice-requests` body `{ client_id, from, to, note }` → 201; emails `media@aimdentallab.com` subject `Invoice copy request: <code> <doctor> (<from> to <to>)`, logs an `activities` row on the client (`invoice_request`).

- [ ] **Step 1: Failing tests:**

```js
assert.deepEqual(resolveRange('2026-12-01', '2026-12-11', '2026-12-11'), { from: '2026-12-01', to: '2026-12-11', isThisMonth: true })
assert.equal(resolveRange('2026-11-01', '2026-11-30', '2026-12-11').isThisMonth, false)
assert.throws(() => resolveRange('2026-12-10', '2026-12-01', '2026-12-11'), (e) => e.status === 400)
assert.throws(() => resolveRange('2025-01-01', '2026-12-11', '2026-12-11'), (e) => e.status === 400)
assert.throws(() => resolveRange('12/01/2026', '2026-12-11', '2026-12-11'), (e) => e.status === 400)
assert.deepEqual(summarizeByDoctor([{ doctor_name: 'A', amount: '10.005' }, { doctor_name: 'B', amount: 20 }, { doctor_name: 'A', amount: 1 }]), { total: 31.01, byDoctor: [{ doctor_name: 'B', amount: 20 }, { doctor_name: 'A', amount: 11.01 }] })
// route: this-month with evidentMtdForRep -> 1234.5 gives billed.total 1234.5, source 'evident'; MTD null -> CRM sum, source 'crm', note present
// route: billing / invoice-requests for another rep's client -> 404; invoice request emails only media@
```

- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `-- src/services/repSales.js src/routes/rep.js test/repSales.test.js test/repRoute.test.js`

### Task 8: Reports

**Files:**
- Create: `Backend/src/services/repReports.js`
- Modify: `Backend/src/routes/rep.js`
- Test: `Backend/test/repReports.test.js`

**Interfaces:**
- Produces: `toCsv(columns: { key, label }[], rows: object[]) -> string` (CRLF, fields with `,`, `"` or newline quoted, `"` doubled, `null` → empty); `GET /api/rep/reports/:kind?format=json|csv&...` for `kind` in `leads` (filters `status`, `brand`, `from`, `to` on created date), `cases` (filters `doctor_id`, `step`, `from`, `to` on booked date), `sales` (filters `from`, `to`; one row per doctor with booked and billed). CSV responds with `Content-Disposition: attachment; filename="<kind>-<from>-to-<to>.csv"`. Unknown kind → 404.

- [ ] **Step 1: Failing tests:** `toCsv([{key:'a',label:'Doctor'}], [{a:'Smith, John'}, {a:'Say "hi"'}, {a:null}])` equals `'Doctor\r\n"Smith, John"\r\n"Say ""hi"""\r\n\r\n'`; route returns 404 for `kind=invoices`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** (reuse `resolveRange` for dates). **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `-- src/services/repReports.js src/routes/rep.js test/repReports.test.js`

### Task 9: Switching reps off, and series setup for admins

**Files:**
- Modify: `Backend/src/routes/auth.js` (login), `Backend/src/routes/users.js`, `Backend/src/routes/reports.js:873`, `Backend/src/services/evidentCrmSync.js` (`resolveRepId`)
- Test: `Backend/test/usersSeries.test.js`

**Interfaces:**
- Produces: login returns 401 `This account is switched off` when `users.active = false`; rep lists in `users.js:13` and `reports.js:873` add `AND active`; `resolveRepId` adds `AND active` (James stays out of `SALESPERSON_TO_REP_EMAIL` too); admin-only `GET /api/users/:id/account-series` → `[{ brand, prefix, first_number }]`, `PUT /api/users/:id/account-series` body `[{ brand, prefix, first_number }]` (prefix must match `^(A|KH)\d$`, `first_number` 101–999, replaces that user's rows) → 200 rows, and `PUT /api/users/:id/active` body `{ active: boolean }`.

- [ ] **Step 1: Failing tests:** prefix `A33` → 400; `KH3` with `first_number` 100 → 400; non-admin → 403; inactive login → 401 with that message.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** full suite → PASS.
- [ ] **Step 5: Commit** `-- src/routes/auth.js src/routes/users.js src/routes/reports.js src/services/evidentCrmSync.js test/usersSeries.test.js`

### Task 10: Frontend routing and rep shell

**Files:**
- Create: `Frontend/src/rep/RepApp.jsx` (shell: navy header with first name, content outlet, bottom tab bar Home / Leads / Doctors / Sales / More), `Frontend/src/rep/repApi.js`
- Modify: `Frontend/src/App.jsx`, `Frontend/src/pages/Login.jsx`, `Frontend/src/lib/roles.js`

**Interfaces:**
- Consumes: Tasks 3–8 endpoints.
- Produces: `repApi` = `{ home(), leads(params), createLead(body), setLeadStatus(id, status), leadActivities(id), addLeadNote(id, text), doctors(), doctorCases(id), sales(from, to), billing(clientId, from, to), requestInvoiceCopy(body), report(kind, params) /* json */, reportCsvUrl(kind, params), sendFeedback(body) }` built on `src/lib/api.js`; CSV download fetches with the bearer token and saves a Blob (no token in URLs). Routes: `/rep` (Home), `/rep/leads`, `/rep/leads/new`, `/rep/leads/:id`, `/rep/doctors`, `/rep/doctors/:id`, `/rep/sales`, `/rep/more`.
- `RepRoute`: logged-in `sales_rep` only (others → `/dashboard`). `ProtectedRoute`/`AdminRoute` and the `*` fallback send `sales_rep` to `/rep`. Login sends `sales_rep` to `/rep`. `ROLE_DESCRIPTIONS.sales_rep` = `'Sales rep app only: own leads, doctors, cases and sales'`.

- [ ] **Step 1: Implement** with placeholder tab pages that render their title.
- [ ] **Step 2: Verify** `cd Frontend && npm run build` → succeeds with no new warnings.
- [ ] **Step 3: Commit** `-- src/rep src/App.jsx src/pages/Login.jsx src/lib/roles.js`

### Task 11: Home and Leads screens

**Files:**
- Create: `Frontend/src/rep/pages/Home.jsx`, `Leads.jsx`, `LeadDetail.jsx`, `AddLead.jsx`

**What each shows (layout A mockup):**
- Home: big "+ Add a lead" button; card "December sales (billed)" with `$current of $target` and teal bar (or "—" when `salesGoal` is null; hidden for doctors-only reps); new doctors `current of target`; "Needs you today" list linking to the lead/doctor.
- Leads: search box, status chips (All + six statuses), rows with doctor, practice, `display_status`, account number or "No account number yet".
- LeadDetail: contact details (tap-to-call/email links), account number, status picker (six statuses; picking Won shows "It counts once the first case books in Evident"), notes list + add note.
- AddLead: doctor (required), practice, phone, email, address, brand (Aim Dental / Kings Highway, required), notes; after save shows the assigned number or "The account number will be added once your number series is set up."

- [ ] **Step 1: Implement.** **Step 2: Verify** `npm run build` succeeds. **Step 3: Commit** `-- src/rep/pages`

### Task 12: Doctors and Sales screens

**Files:**
- Create: `Frontend/src/rep/pages/Doctors.jsx`, `DoctorDetail.jsx`, `Sales.jsx`, `Frontend/src/rep/DateRangePicker.jsx`, `Frontend/src/rep/RepPDF.jsx`

**Interfaces:**
- `DateRangePicker` presets: This month, Last month, This quarter, This year, Custom (`from`/`to` inputs); emits `{ from, to }` as `YYYY-MM-DD` in New York time.
- `RepPDF.jsx` exports `downloadBillingSummaryPdf(data)` and `downloadReportPdf(kind, data)` using `@react-pdf/renderer` like `components/ReportPDF.jsx`.

**What each shows:** Doctors list (name, practice, open cases, last booked); DoctorDetail with cases and their four-step progress (held cases flagged), "Billing summary" (date range, rows, total, label "Billing summary (not an invoice)", Download PDF / CSV) and "Request invoice copy" (date range + optional note → confirmation "Sent to the office. They'll send the official invoices from Evident."). Sales: date range, booked and billed totals, per-doctor list, and the CRM note when returned.

- [ ] **Step 1: Implement.** **Step 2: Verify** `npm run build`. **Step 3: Commit** `-- src/rep`

### Task 13: More: Reports and Feedback

**Files:**
- Create: `Frontend/src/rep/pages/More.jsx`

**What it shows:** Reports section (pick Leads / Doctors & cases / Sales, the filters from Task 8, Download PDF or CSV); Send feedback (type Bug / Idea / Other → `bug`/`feature`/`general`, subject, message → existing `POST /api/feedback`); Sign out.

- [ ] **Step 1: Implement.** **Step 2: Verify** `npm run build`. **Step 3: Commit** `-- src/rep/pages/More.jsx`

### Task 14: Users page: series and on/off

**Files:**
- Modify: `Frontend/src/pages/Users.jsx`

**What it shows (admins):** for each `sales_rep`, an "Account number series" row per brand (prefix, first number) saved via `PUT /api/users/:id/account-series`, and an "Active" switch via `PUT /api/users/:id/active`; switched-off users greyed.

- [ ] **Step 1: Implement.** **Step 2: Verify** `npm run build`. **Step 3: Commit** `-- src/pages/Users.jsx`

### Task 15: Ship

- [ ] **Step 1:** Apply `v43` on prod (session-port runner), then check: `SELECT active FROM users WHERE email='james@aimdentallab.com'` → `false`; `\d leads` shows the three new columns.
- [ ] **Step 2:** Push Backend (Render deploys), then Frontend (Vercel deploys). Not between 5 and 11 AM New York.
- [ ] **Step 3:** With the owner's OK, create one synthetic `sales_rep` ("Rep App Test") and one series for it using an unused prefix agreed with the owner; sign in on a phone; add one lead, move it to Contacted and Won, check the media@ email, the Leads list, Home, Doctors, Sales, a CSV and a PDF download, an invoice-copy request and feedback. Then delete the synthetic lead, its activities, its series and the user.
- [ ] **Step 4:** When Elizabeth confirms the series, enter them on the Users page for William, Frederick and Yoel.
- [ ] **Step 5:** Update `CLAUDE.md` (rep app, `/api/rep`, `rep_account_series`, `users.active`) and `CHANGELOG.md`; commit with explicit paths.
