// Daily Evident -> CRM case sync (user, 2026-11-28): keeps the CRM's copy of
// every Evident case current from four reports Cowork set up for the CRM on
// 2026-11-25 (all to media@, Mon-Sun):
//   Cases Booked Today - AIM CRM (#120, 19:00 Central): each case booked that day
//   Cases Sent Today - AIM CRM   (#121, 22:00): each case with a shipping date that day
//   Open Cases - AIM CRM         (#122, 22:00): every case not Sent or Cancelled
//   Invoices Today - AIM CRM     (#123, 19:00): each case billed that day; total = #118
// Each case report has one row per case (Ref first), the case's current status
// as a filled column under its status name (Arrived, Held, ...), and a totals row
// with a blank Ref. Replaces the arrivals-and-billing sync in evidentCrmSync.js,
// which could not see status changes.
//
// The work is split in two so it can be checked before anything is written:
// planEvidentDay() decides every change from the emails and the CRM's current
// cases (pure), applyEvidentPlan() writes them.
const db = require('../config/db')
const { parseTable, repKeyFromSalesperson } = require('./evidentReport/parseEvident')
const { fetchEvidentEmailsInRange, isVerifiedEvident } = require('./evidentReport/gmailFetch')
const { normalizeDoctorName, resolveRepId, isTestAccount, gmailDateBounds } = require('./evidentCrmSync')
const { syncClientRevenue } = require('./clientRevenue')
const { confirmWonLeads } = require('./repLeads')

const REPORT_SUBJECTS = {
  booked: 'Cases Booked Today - AIM CRM',
  sent: 'Cases Sent Today - AIM CRM',
  open: 'Open Cases - AIM CRM',
  invoices: 'Invoices Today - AIM CRM',
}

// A separate report Cowork sets up (a copy of Open Cases sent at 1 PM Central,
// so the existing reports stay as they are): the midday update
// (jobs/evidentMiddaySync.js) reads only this one.
const MIDDAY_OPEN_SUBJECT = 'Open Cases (Midday) - AIM CRM'

const EVIDENT_STATUSES = ['Input', 'New', 'Arrived', 'Held', 'Complete', 'Sent', 'Cancelled']
// "Closed": the case left Open Cases without showing up in Cases Sent Today
// (sent on a day whose email never came, or cancelled). Never treated as Sent.
const CLOSED_STATUSES = new Set(['Sent', 'Cancelled', 'Closed'])
const isOpen = (s) => Boolean(s) && !CLOSED_STATUSES.has(s)

// The CRM's own stages (lib/cases.js STAGES) for each Evident status.
const STATUS_TO_STAGE = {
  Input: 'Case Received', New: 'Case Received',
  Arrived: 'In Production', Held: 'In Production',
  Complete: 'Ready for Dispatch',
  Sent: 'Completed', Cancelled: 'Completed', Closed: 'Completed',
}

// Clients whose revenue was entered by hand and have no cases (2026-08-31):
// never recomputed.
const PROTECTED_CLIENTS = new Set(['Dr. Carlos Mendez', 'Dr. Helen Park', 'Dr. Patricia Walsh', 'Dr. Robert Kim', 'Dr. Thomas Grant', 'Dr. Yuki Tanaka'])
// Evident customers whose CRM client exists under another spelling (2026-11-28).
// KH2290 (2026-12-09, Yoel Klein's): Evident calls it "HARBOR DENTAL", the
// same name as KH2217's CRM client, so its own client has the code added.
const CLIENT_FOR_CODE = { KH2237: 'Chemed Health', KH2290: 'HARBOR DENTAL (KH2290)' }

// The full history was loaded from exports taken on this day (2026-11-28 run of
// scripts/backfill-evident-history.js); billing on or before it is already in
// cases.billed_value, so only later invoice days add to it.
const HISTORY_LOADED_THROUGH = '2026-11-25'

// Cases are closed from an Open Cases email only when it looks whole: it has
// its totals row and its rows add up to it, and it lists at least this share
// of the cases the CRM has open. Even then, at most MAX_CLOSURES_PER_DAY are
// closed; more than that closes none and alerts the approver. (A day normally
// closes only a handful: a case sent that day shows in Cases Sent Today.)
const MIN_OPEN_SHARE = 0.9
const MAX_CLOSURES_PER_DAY = 75

// A doctor with no rep in the CRM gets the rep Evident names as a case's
// salesperson, for any rep resolveRepId knows (never moves a doctor from one
// rep to another). Yoel only from 2026-12-08; every rep from 2026-12-12 (user:
// the CRM should carry the reps Evident assigns).

// Evident's placeholder customer: a scan arrives under it and is later moved
// to the real doctor in Evident.
const isPlaceholderCustomer = (name) => /evismart\s+default\s+customer/i.test(String(name || ''))

// True when an existing case should be filed under another doctor: Evident now
// names a real doctor for it, and the CRM has it under the placeholder or under
// another customer code than Evident's (the case was moved in Evident).
function needsRefiling(rec, currentClient, currentCode) {
  if (!rec.code || !rec.customerName || isPlaceholderCustomer(rec.customerName)) return false
  if (isTestAccount(rec.customerName, rec.code)) return false
  return isPlaceholderCustomer(currentClient) || Boolean(currentCode && currentCode !== rec.code)
}

const num = (s) => {
  const n = parseFloat(String(s == null ? '' : s).replace(/[,$]/g, '').trim())
  return Number.isNaN(n) ? 0 : n
}
const day = (s) => (/^\d{4}-\d{2}-\d{2}/.test(String(s || '').trim()) ? String(s).trim().slice(0, 10) : null)
const round2 = (n) => Math.round(n * 100) / 100
const brandFromCode = (code) => (/^KH/i.test(code || '') ? 'Kings Highway' : 'Aim Dental')

// The table of one case report as { cases, total, consistent }, or null when the
// email has no readable table with a Ref column. Columns are found by header, so
// a report without (say) Last (Shipping) still reads; missing fields are null.
function parseCaseReport(html) {
  const table = parseTable(String(html || ''))
  if (!table) return null
  const h = table.headers.map((x) => x.trim())
  const at = (name) => h.indexOf(name)
  const ref = at('Ref')
  if (ref < 0) return null
  const col = {
    patient: at('Case Number'), code: at('Customer Code'), name: at('Customer Name'),
    salesperson: at('Salesperson'), product: at('Product Name'), value: at('Sales Value (Total)'),
    booked: at('First Booking'), arrived: at('First Arrival'), ship: at('Last (Shipping)'),
  }
  const statusCols = EVIDENT_STATUSES.map((s) => [s, at(s)]).filter(([, i]) => i >= 0)
  const get = (r, i) => (i >= 0 ? String(r[i] == null ? '' : r[i]).trim() : null)
  const cases = []
  let totalRow = null
  for (const r of table.rows) {
    if (get(r, ref) === '') { totalRow = r; continue }
    const status = (statusCols.find(([, i]) => get(r, i) !== '') || [null])[0]
    cases.push({
      ref: get(r, ref),
      patient: get(r, col.patient),
      code: get(r, col.code),
      customerName: get(r, col.name),
      salesperson: get(r, col.salesperson),
      product: get(r, col.product),
      value: col.value >= 0 ? num(get(r, col.value)) : null,
      bookedOn: day(get(r, col.booked)),
      arrivedOn: day(get(r, col.arrived)),
      shipDate: day(get(r, col.ship)),
      // The report has a Last (Shipping) column and it is empty for this case
      // (Evident clears it, e.g. when a case is put on hold).
      shipBlank: col.ship >= 0 && get(r, col.ship) === '',
      evidentStatus: status,
    })
  }
  const sum = round2(cases.reduce((n, c) => n + (c.value || 0), 0))
  const total = totalRow && col.value >= 0 ? num(totalRow[col.value]) : null
  return { cases, total, consistent: total === null || Math.abs(total - sum) <= 0.05 }
}

// Invoices Today: [{ ref, code, amount, invoiceDate }] plus its totals row.
function parseInvoiceReport(html) {
  const table = parseTable(String(html || ''))
  if (!table) return null
  const h = table.headers.map((x) => x.trim())
  const ref = h.indexOf('Ref')
  const amount = h.indexOf('Sales Value (Total Billed)')
  const date = h.indexOf('Last (Invoice)')
  const code = h.indexOf('Customer Code')
  if (ref < 0 || amount < 0) return null
  const rows = []
  let totalRow = null
  for (const r of table.rows) {
    const x = String(r[ref] == null ? '' : r[ref]).trim()
    if (x === '') { totalRow = r; continue }
    rows.push({ ref: x, code: code >= 0 ? String(r[code] || '').trim() : null, amount: num(r[amount]), invoiceDate: date >= 0 ? day(r[date]) : null })
  }
  const sum = round2(rows.reduce((n, r) => n + r.amount, 0))
  const total = totalRow ? num(totalRow[amount]) : null
  return { rows, total, consistent: total === null || Math.abs(total - sum) <= 0.05 }
}

// Every change for one Evident business day, worked out from that day's four
// reports and the CRM's current cases (Map ref -> { evident_status }).
// Reports are applied in the order booked, sent, open: Open Cases is the
// evening's full snapshot, so it has the last word on an open case's status.
// closeMissing: false for a midday snapshot, which never closes a case (one
// that shipped in the morning only shows in the evening's Cases Sent Today).
function planEvidentDay({ date, booked = null, sent = null, open = null, invoices = null, current = new Map(), closeMissing = true }) {
  const merged = new Map()
  const notes = []
  const take = (report, source) => {
    if (!report) return
    if (!report.consistent) notes.push(`${source}: the rows do not add up to the report's own total; used anyway`)
    for (const c of report.cases) {
      const prev = merged.get(c.ref) || { ref: c.ref }
      const next = { ...prev }
      for (const [k, v] of Object.entries(c)) if (v !== null && v !== '' && v !== undefined) next[k] = v
      if (c.evidentStatus) next.statusSource = source
      // Only the Open Cases snapshot (evening or midday) clears a ship date:
      // a booked-today row can be blank before Evident sets one.
      if (source === 'open-cases') next.clearShip = Boolean(c.shipBlank)
      merged.set(c.ref, next)
    }
  }
  take(booked, 'booked-today')
  take(sent, 'sent-today')
  take(open, 'open-cases')

  const skipped = []
  const upserts = []
  for (const rec of merged.values()) {
    if (isTestAccount(rec.customerName, rec.code)) { skipped.push({ ref: rec.ref, why: 'test account' }); continue }
    const cur = current.get(rec.ref)
    if (!cur && !rec.customerName) { skipped.push({ ref: rec.ref, why: 'no doctor name in Evident' }); continue }
    if (rec.evidentStatus === 'Cancelled') rec.value = 0
    upserts.push({ ...rec, exists: Boolean(cur), fromStatus: cur ? cur.evident_status || null : null })
  }

  // Cases the CRM has open that tonight's Open Cases no longer lists, and that
  // weren't in Cases Sent Today either, are closed (see "Closed" above). Only
  // from an Open Cases email that looks whole.
  const closures = []
  if (open && closeMissing) {
    const openRefs = new Set(open.cases.map((c) => c.ref))
    // A case with no Evident status yet (in the CRM but not in the 2026-11-25
    // export) counts as open until Evident's open list says otherwise.
    const crmOpen = [...current.entries()].filter(([, c]) => isOpen(c.evident_status) || !c.evident_status)
    const looksWhole = open.consistent && open.total !== null && openRefs.size >= crmOpen.length * MIN_OPEN_SHARE
    if (!looksWhole) {
      notes.push(`open-cases: lists ${openRefs.size} cases against ${crmOpen.length} open in the CRM${open.total === null ? ', and has no totals row' : ''}; no case was closed from it`)
    } else {
      const candidates = []
      for (const [ref, c] of crmOpen) {
        if (openRefs.has(ref)) continue
        const m = merged.get(ref)
        if (m && m.evidentStatus && !isOpen(m.evidentStatus)) continue // Sent/Cancelled today, already an upsert
        candidates.push({ ref, fromStatus: c.evident_status })
      }
      if (candidates.length > MAX_CLOSURES_PER_DAY) {
        notes.push(`open-cases: ${candidates.length} open CRM cases are missing from it, more than the ${MAX_CLOSURES_PER_DAY} allowed in a day; none was closed (e.g. ${candidates.slice(0, 10).map((c) => c.ref).join(', ')})`)
      } else {
        closures.push(...candidates)
      }
    }
  }

  const invoiceRows = invoices ? invoices.rows.map((r) => ({ ...r, invoiceDate: r.invoiceDate || date })) : []
  if (invoices && !invoices.consistent) notes.push('invoices-today: the rows do not add up to the report\'s own total')
  return { date, upserts, closures, invoiceRows, skipped, notes }
}

// Writes a plan. Returns counts. `rollback: true` runs every write and then
// undoes it (to check the SQL against the real database without changing it).
async function applyEvidentPlan(plan, { rollback = false } = {}) {
  const out = { inserted: 0, updated: 0, statusChanges: 0, closed: 0, invoiceDays: 0, billedAdded: 0, newClients: [] }
  const touched = new Set()
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    const event = (caseId, ref, from, to, source) => client.query(
      `INSERT INTO case_status_events (case_id, evident_case_number, from_status, to_status, status_date, source)
       VALUES ($1,$2,$3,$4,$5,$6)`, [caseId, ref, from, to, plan.date, source])

    // The doctor (exact clients.doctor_name) a case row belongs under, creating
    // the doctor if the CRM has none. byCode (for a case moved in Evident):
    // first the CRM doctor already holding that customer code, when there is
    // exactly one, or the one whose name matches Evident's among several.
    const clientFor = async (r, { byCode = false } = {}) => {
      if (CLIENT_FOR_CODE[r.code]) return CLIENT_FOR_CODE[r.code]
      const { rows: clients } = await client.query('SELECT doctor_name, evident_customer_code FROM clients')
      const sameName = (c) => normalizeDoctorName(c.doctor_name) === normalizeDoctorName(r.customerName)
      if (byCode) {
        const withCode = clients.filter((c) => c.evident_customer_code === r.code && !isPlaceholderCustomer(c.doctor_name))
        const pick = withCode.length === 1 ? withCode[0] : withCode.find(sameName)
        if (pick) return pick.doctor_name
      }
      const match = clients.find(sameName)
      if (match) return match.doctor_name
      // No doctor of Evident's spelling, but exactly one holds its customer code
      // (e.g. a merged duplicate, 2026-12-12): that is the doctor, not a new one.
      const holders = r.code ? clients.filter((c) => c.evident_customer_code === r.code && !isPlaceholderCustomer(c.doctor_name)) : []
      if (holders.length === 1) return holders[0].doctor_name
      await client.query(
        `INSERT INTO clients (doctor_name, brand, total_revenue, case_count, assigned_to, evident_customer_code, created_at, updated_at)
         VALUES ($1,$2,0,0,$3,$4,NOW(),NOW())`,
        [r.customerName, brandFromCode(r.code), await resolveRepId(r.salesperson, client), r.code || null])
      out.newClients.push(`${r.code} ${r.customerName}`)
      return r.customerName
    }
    const repFor = new Map() // doctor_name -> an Evident salesperson naming a known rep

    for (const r of plan.upserts) {
      const stage = r.evidentStatus ? STATUS_TO_STAGE[r.evidentStatus] : null
      if (r.exists) {
        const { rows } = await client.query(
          `UPDATE cases c SET
             patient = COALESCE(NULLIF($2,''), c.patient), product = COALESCE(NULLIF($3,''), c.product),
             value = COALESCE($4, c.value), evident_customer_code = COALESCE(NULLIF($5,''), c.evident_customer_code),
             booked_on = COALESCE($6, c.booked_on), arrived_on = COALESCE($7, c.arrived_on),
             ship_date = CASE WHEN $11 THEN NULL ELSE COALESCE($8, c.ship_date) END,
             evident_status = COALESCE($9, c.evident_status), status = COALESCE($10, c.status),
             wip_value = GREATEST(COALESCE($4, c.value) - COALESCE(c.billed_value,0), 0),
             evident_synced_at = NOW(), updated_at = NOW()
           FROM (SELECT id, evident_customer_code AS old_code FROM cases WHERE evident_case_number = $1) o
           WHERE c.id = o.id
           RETURNING c.id, c.client_name, o.old_code`,
          [r.ref, r.patient, r.product, r.value, r.code, r.bookedOn, r.arrivedOn, r.shipDate, r.evidentStatus, stage, Boolean(r.clearShip)])
        if (!rows[0]) continue
        out.updated++
        let clientName = rows[0].client_name
        if (needsRefiling(r, clientName, rows[0].old_code)) {
          const target = await clientFor(r, { byCode: true })
          if (target && target !== clientName) {
            await client.query('UPDATE cases SET client_name = $1, brand = $2, updated_at = NOW() WHERE id = $3', [target, brandFromCode(r.code), rows[0].id])
            ;(out.refiled = out.refiled || []).push(`${r.ref}: ${clientName} -> ${target}`)
            touched.add(clientName)
            clientName = target
          }
        }
        touched.add(clientName)
        if (repKeyFromSalesperson(r.salesperson) && !isPlaceholderCustomer(clientName)) repFor.set(clientName, r.salesperson)
        if (r.evidentStatus && r.evidentStatus !== r.fromStatus) {
          out.statusChanges++
          await event(rows[0].id, r.ref, r.fromStatus, r.evidentStatus, r.statusSource)
        }
        continue
      }
      // A case new to the CRM: file it under its doctor, creating the doctor if needed.
      const clientName = await clientFor(r)
      if (repKeyFromSalesperson(r.salesperson) && !isPlaceholderCustomer(clientName)) repFor.set(clientName, r.salesperson)
      const value = r.value || 0
      const { rows } = await client.query(
        `INSERT INTO cases (case_number, evident_case_number, client_name, brand, case_type, patient, product, value, billed_value, wip_value,
           status, evident_status, evident_customer_code, booked_on, arrived_on, ship_date, stage_history, evident_synced_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'Other',$5,$6,$7,0,$7,$8,$9,$10,$11,$12,$13,'[]'::jsonb,NOW(),$14::timestamptz,NOW())
         RETURNING id`,
        [`EVD-${r.ref}`, r.ref, clientName, brandFromCode(r.code), r.patient || '', r.product || '', value,
          stage || 'In Production', r.evidentStatus, r.code || null, r.bookedOn, r.arrivedOn, r.shipDate,
          `${r.bookedOn || r.arrivedOn || plan.date}T00:00:00Z`])
      out.inserted++
      touched.add(clientName)
      if (r.evidentStatus) { out.statusChanges++; await event(rows[0].id, r.ref, null, r.evidentStatus, r.statusSource) }
    }

    // Doctors with no rep get the one Evident names (see above).
    for (const [name, salesperson] of repFor) {
      const repId = await resolveRepId(salesperson, client)
      if (!repId) continue
      const { rowCount } = await client.query(
        'UPDATE clients SET assigned_to = $1, updated_at = NOW() WHERE doctor_name = $2 AND assigned_to IS NULL', [repId, name])
      if (rowCount) (out.assignedClients = out.assignedClients || []).push(`${name} -> ${salesperson}`)
    }

    // Sales rep app: a lead whose account number just booked a case is now a
    // doctor (repLeads.confirmWonLeads). Placeholder customers' codes aren't theirs.
    const bookedCodes = plan.upserts.filter((r) => r.code && !isPlaceholderCustomer(r.customerName)).map((r) => r.code)
    const won = await confirmWonLeads(client, bookedCodes)
    out.confirmedLeads = won.confirmed.map((c) => `${c.code} ${c.doctorName}`)
    out.unmatchedLeadCodes = won.unmatched

    for (const c of plan.closures) {
      const { rows } = await client.query(
        `UPDATE cases SET evident_status='Closed', status='Completed', wip_value=0, evident_synced_at=NOW(), updated_at=NOW()
         WHERE evident_case_number=$1 RETURNING id, client_name`, [c.ref])
      if (!rows[0]) continue
      out.closed++
      touched.add(rows[0].client_name)
      await event(rows[0].id, c.ref, c.fromStatus, 'Closed', 'open-cases')
    }

    // Billing: one row per case per day; a resent day's email replaces its rows,
    // and only the change is added to the case's billed total.
    for (const inv of plan.invoiceRows) {
      const { rows } = await client.query(
        `WITH old AS (SELECT amount FROM evident_invoice_days WHERE evident_case_number=$1 AND invoice_date=$2),
              up AS (INSERT INTO evident_invoice_days (evident_case_number, invoice_date, amount, customer_code, updated_at)
                     VALUES ($1,$2,$3,$4,NOW())
                     ON CONFLICT (evident_case_number, invoice_date) DO UPDATE SET amount=EXCLUDED.amount, customer_code=EXCLUDED.customer_code, updated_at=NOW()
                     RETURNING amount)
         SELECT (SELECT amount FROM up) - COALESCE((SELECT amount FROM old), 0) AS delta`,
        [inv.ref, inv.invoiceDate, inv.amount, inv.code || null])
      out.invoiceDays++
      const delta = Number(rows[0].delta) || 0
      if (inv.invoiceDate <= HISTORY_LOADED_THROUGH) continue
      const { rows: upd } = await client.query(
        `UPDATE cases SET billed_value = COALESCE(billed_value,0) + $2,
           wip_value = GREATEST(value - (COALESCE(billed_value,0) + $2), 0),
           last_invoice_date = GREATEST(COALESCE(last_invoice_date, $3::date), $3::date), updated_at = NOW()
         WHERE evident_case_number=$1 RETURNING client_name`, [inv.ref, delta, inv.invoiceDate])
      if (upd[0]) { out.billedAdded = round2(out.billedAdded + delta); touched.add(upd[0].client_name) }
    }
    await client.query(rollback ? 'ROLLBACK' : 'COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
  if (rollback) return out
  for (const name of touched) if (name && !PROTECTED_CLIENTS.has(name)) await syncClientRevenue(name)
  return out
}

// After a day is applied: does the CRM agree with that day's reports? Each
// mismatch is a plain sentence for the alert email.
async function checkEvidentDay(plan, reports) {
  const problems = []
  for (const [key, subject] of Object.entries(REPORT_SUBJECTS)) {
    if (!reports[key]) problems.push(`No "${subject}" email for ${plan.date}.`)
  }
  const skippedRefs = new Set(plan.skipped.map((s) => s.ref))
  if (reports.booked) {
    const refs = reports.booked.cases.map((c) => c.ref).filter((r) => !skippedRefs.has(r))
    const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM cases WHERE evident_case_number = ANY($1)', [refs])
    if (rows[0].n !== refs.length) problems.push(`Cases Booked Today lists ${refs.length} cases; ${rows[0].n} are in the CRM.`)
  }
  if (reports.open) {
    const refs = new Set(reports.open.cases.map((c) => c.ref).filter((r) => !skippedRefs.has(r)))
    const { rows } = await db.query(`SELECT evident_case_number AS ref FROM cases WHERE evident_status IS NOT NULL AND evident_status NOT IN ('Sent','Cancelled','Closed')`)
    const crm = new Set(rows.map((r) => r.ref))
    const notInCrm = [...refs].filter((r) => !crm.has(r))
    const notInEvident = [...crm].filter((r) => !refs.has(r))
    if (notInCrm.length || notInEvident.length) {
      problems.push(`Open cases: Evident lists ${refs.size}, the CRM has ${crm.size} open` +
        `${notInCrm.length ? `; open in Evident only: ${notInCrm.slice(0, 15).join(', ')}` : ''}` +
        `${notInEvident.length ? `; open in the CRM only: ${notInEvident.slice(0, 15).join(', ')}` : ''}.`)
    }
  }
  if (reports.invoices && reports.invoices.total !== null) {
    const { rows } = await db.query('SELECT COALESCE(SUM(amount),0)::numeric AS t FROM evident_invoice_days WHERE invoice_date=$1', [plan.date])
    const crmTotal = round2(Number(rows[0].t))
    if (Math.abs(crmTotal - reports.invoices.total) > 0.05) problems.push(`Billing on ${plan.date}: Invoices Today says $${reports.invoices.total.toFixed(2)}, the CRM has $${crmTotal.toFixed(2)}.`)
  }
  return problems.concat(plan.notes)
}

// True for a report email that can be trusted for `date`: from Evident's own
// mailbox, verified by Gmail as sent by evidentlabs.com, and sent (by its own
// signed Date header) on that day, so an old genuine email re-sent later
// cannot be applied to a new day.
function isTrustedReport(m, date) {
  return m.from === 'support@evidentlabs.com' && isVerifiedEvident(m.authResults) && m.sentDate === date
}

// The four reports for one Evident business day, each the newest trusted email
// (see isTrustedReport) of that exact subject received on `date` (New York),
// parsed; null when missing. Any other email is ignored and logged.
async function fetchEvidentDay(date) {
  const bounds = gmailDateBounds(date)
  const out = {}
  for (const [key, subject] of Object.entries(REPORT_SUBJECTS)) {
    const found = (await fetchEvidentEmailsInRange(`subject:"${subject}" ${bounds}`))
      .filter((m) => m.date === date && String(m.subject || '').trim() === subject)
    const msgs = found.filter((m) => isTrustedReport(m, date))
      .sort((a, b) => (b.internalDate || 0) - (a.internalDate || 0))
    if (found.length > msgs.length) console.warn(`[evident-case-sync] ignored ${found.length - msgs.length} "${subject}" email(s) for ${date} that were not verified as Evident\'s own for that day`)
    out[key] = msgs[0] ? (key === 'invoices' ? parseInvoiceReport(msgs[0].html) : parseCaseReport(msgs[0].html)) : null
  }
  return out
}

// The newest trusted midday Open Cases email received on `date`, parsed; null when missing.
async function fetchMiddayOpenCases(date) {
  const found = (await fetchEvidentEmailsInRange(`subject:"${MIDDAY_OPEN_SUBJECT}" ${gmailDateBounds(date)}`))
    .filter((m) => m.date === date && String(m.subject || '').trim() === MIDDAY_OPEN_SUBJECT)
  const msgs = found.filter((m) => isTrustedReport(m, date)).sort((a, b) => (b.internalDate || 0) - (a.internalDate || 0))
  return msgs[0] ? parseCaseReport(msgs[0].html) : null
}

// "New Clients - Contact Info (Daily)" (to media@, each evening): despite its
// name, one row per customer that booked that day, with Evident's email(s),
// phone and mobile. Read after each real daily sync to fill a CRM doctor's
// blank phone or email (never overwrites one already there) (user, 2026-12-12).
const CONTACT_SUBJECT = 'New Clients - Contact Info (Daily)'

// [{ code, name, email, phone }]: the first address of the email cell, and the
// phone, else the mobile. null when the email has no readable table.
function parseContactReport(html) {
  const table = parseTable(String(html || ''))
  if (!table) return null
  const h = table.headers.map((x) => x.trim())
  const at = (n) => h.indexOf(n)
  const code = at('Customer Code')
  if (code < 0) return null
  const get = (r, i) => (i >= 0 ? String(r[i] == null ? '' : r[i]).trim() : '')
  const rows = []
  for (const r of table.rows) {
    const c = get(r, code)
    if (!c || c.toUpperCase() === 'EVISMART') continue
    const email = (get(r, at('Customer Email')).split(/[\s,;]+/).find((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) || '').toLowerCase()
    rows.push({ code: c, name: get(r, at('Customer Name')), email, phone: get(r, at('Customer Phone')) || get(r, at('Customer Mobile')) })
  }
  return rows
}

// Fills blank phone/email on every CRM doctor holding each row's customer code.
// Returns ["KH2102 DR. ROBERT ADLER: phone, email", ...] for what it filled.
async function fillClientContacts(rows, q = db) {
  const filled = []
  for (const r of rows || []) {
    if (!r.email && !r.phone) continue
    const { rows: done } = await q.query(
      `WITH before AS (
         SELECT id, COALESCE(phone,'') = '' AND $2 <> '' AS fill_phone, COALESCE(email,'') = '' AND $3 <> '' AS fill_email
         FROM clients WHERE evident_customer_code = $1)
       UPDATE clients cl SET
         phone = CASE WHEN b.fill_phone THEN $2 ELSE cl.phone END,
         email = CASE WHEN b.fill_email THEN $3 ELSE cl.email END,
         updated_at = NOW()
       FROM before b WHERE cl.id = b.id AND (b.fill_phone OR b.fill_email)
       RETURNING cl.doctor_name, b.fill_phone, b.fill_email`,
      [r.code, r.phone || '', r.email || ''])
    for (const d of done) filled.push(`${r.code} ${d.doctor_name}: ${[d.fill_phone && 'phone', d.fill_email && 'email'].filter(Boolean).join(', ')}`)
  }
  return filled
}

async function fetchContactReport(date) {
  const found = (await fetchEvidentEmailsInRange(`subject:"${CONTACT_SUBJECT}" ${gmailDateBounds(date)}`))
    .filter((m) => m.date === date && String(m.subject || '').trim() === CONTACT_SUBJECT)
  const msgs = found.filter((m) => isTrustedReport(m, date)).sort((a, b) => (b.internalDate || 0) - (a.internalDate || 0))
  return msgs[0] ? parseContactReport(msgs[0].html) : null
}

// The midday update for today: status changes and new cases from the midday
// Open Cases snapshot. No closures and no billing (the evening reports and the
// next morning's sync do those).
async function syncEvidentMiddayForDate(date, { apply = true, fetchOpen = fetchMiddayOpenCases } = {}) {
  const open = await fetchOpen(date)
  if (!open) return { date, found: false }
  const plan = planEvidentDay({ date, open, current: await currentEvidentCases(), closeMissing: false })
  const changes = plan.upserts.filter((u) => u.evidentStatus && u.evidentStatus !== u.fromStatus)
  const summary = {
    date, found: true, mode: apply ? 'applied' : 'dry run', openCases: open.cases.length,
    newCases: plan.upserts.filter((u) => !u.exists).length, statusChanges: changes.length,
    skipped: plan.skipped, notes: plan.notes,
  }
  if (apply) summary.applied = await applyEvidentPlan(plan)
  return summary
}

async function currentEvidentCases() {
  const { rows } = await db.query('SELECT evident_case_number, evident_status FROM cases WHERE evident_case_number IS NOT NULL')
  return new Map(rows.map((r) => [r.evident_case_number, { evident_status: r.evident_status }]))
}

// One day, start to finish. `apply: false` works everything out and writes nothing.
async function syncEvidentCasesForDate(date, { apply = true, fetchContacts = fetchContactReport } = {}) {
  const reports = await fetchEvidentDay(date)
  const plan = planEvidentDay({ date, ...reports, current: await currentEvidentCases() })
  const changes = plan.upserts.filter((u) => u.evidentStatus && u.evidentStatus !== u.fromStatus)
  const byKind = {}
  for (const u of changes) { const k = `${u.fromStatus || 'new'} -> ${u.evidentStatus}`; byKind[k] = (byKind[k] || 0) + 1 }
  const summary = {
    date, mode: apply ? 'applied' : 'dry run',
    reportsFound: Object.fromEntries(Object.entries(reports).map(([k, v]) => [k, v ? (v.cases || v.rows).length : null])),
    newCases: plan.upserts.filter((u) => !u.exists).length,
    statusChanges: byKind,
    statusChangeExamples: changes.slice(0, 20).map((u) => `${u.ref}: ${u.fromStatus || 'new'} -> ${u.evidentStatus}`),
    closures: plan.closures.map((c) => c.ref),
    invoiceRows: plan.invoiceRows.length,
    invoiceTotal: reports.invoices ? reports.invoices.total : null,
    skipped: plan.skipped,
    notes: plan.notes,
  }
  if (!apply) return summary
  summary.applied = await applyEvidentPlan(plan)
  summary.problems = await checkEvidentDay(plan, reports)
  // Contact info is extra: a missing email or a failure here never fails the day.
  try {
    const contacts = await fetchContacts(date)
    summary.applied.contactsFilled = contacts ? await fillClientContacts(contacts) : []
    if (!contacts) summary.applied.contactsNote = `No "${CONTACT_SUBJECT}" email for ${date}.`
  } catch (err) {
    console.error('[evident-case-sync] contact info not applied:', err)
    summary.applied.contactsNote = `Contact info for ${date} was not applied: ${err.message}`
  }
  return summary
}

module.exports = {
  MIDDAY_OPEN_SUBJECT, syncEvidentMiddayForDate,
  REPORT_SUBJECTS, MAX_CLOSURES_PER_DAY, STATUS_TO_STAGE, PROTECTED_CLIENTS, CLIENT_FOR_CODE, HISTORY_LOADED_THROUGH,
  isTrustedReport, parseCaseReport, parseInvoiceReport, planEvidentDay, applyEvidentPlan, checkEvidentDay, syncEvidentCasesForDate, isOpen,
  CONTACT_SUBJECT, parseContactReport, fillClientContacts, isPlaceholderCustomer, needsRefiling,
}
