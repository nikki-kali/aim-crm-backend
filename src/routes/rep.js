// /api/rep — the sales rep app (docs/superpowers/specs/2026-12-12-sales-rep-app-design.md).
// Every route works on one rep's data (req.repId, see middleware/repScope.js);
// asking for another rep's lead, doctor or case by id gives 404.
const express = require('express')
const db = require('../config/db')
const auth = require('../middleware/auth')
const repScope = require('../middleware/repScope')
const { scoreFromLead } = require('../services/scoring')
const { assignAccountNumber } = require('../services/accountNumbers')
const { computeRepMonthProgress } = require('../services/salesRepDailyReport')
const { buildNeedsYou } = require('../services/repHome')
const { todayEt } = require('../services/cronRuns')
const { publicStep } = require('../services/caseTracking')
const {
  REP_LEAD_STATUSES,
  leadDisplayStatus,
  needsAccountNumber,
  notifyNumberAssigned,
} = require('../services/repLeads')

const router = express.Router()
router.use(auth, repScope)

const BRANDS = ['Aim Dental', 'Kings Highway']

const LEAD_COLUMNS = `id, doctor_name, clinic_name, brand, phone, email, address, notes, status,
  evident_customer_code, last_contacted_at, won_marked_at, won_confirmed_at,
  converted_to_client_id, created_at`

function withDisplay(lead) {
  return { ...lead, display_status: leadDisplayStatus(lead) }
}

// The rep whose data this request is about: the signed-in rep, or the one
// an admin named.
async function repUserFor(req) {
  if (req.user.id === req.repId) return { id: req.user.id, name: req.user.name, email: req.user.email }
  const { rows } = await db.query("SELECT id, name, email FROM users WHERE id = $1 AND role = 'sales_rep'", [req.repId])
  return rows[0] || null
}

async function repNameFor(req) {
  const rep = await repUserFor(req)
  return rep ? rep.name : 'Unknown rep'
}

const clean = (v) => (typeof v === 'string' ? v.trim() : '')

// Runs fn(client) in one transaction and returns its result.
async function inTransaction(fn) {
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

// ── Leads ───────────────────────────────────────────────────────────────────

// GET /api/rep/leads?status=&search= — the rep's leads, converted ones
// included (they're the doctors that became Won), archived ones not.
router.get('/leads', async (req, res, next) => {
  try {
    const params = [req.repId]
    let where = 'assigned_to = $1 AND COALESCE(is_archived, false) = false'
    if (req.query.status && REP_LEAD_STATUSES.includes(req.query.status)) {
      params.push(req.query.status)
      where += ` AND status = $${params.length}`
    }
    const search = clean(req.query.search)
    if (search) {
      params.push(`%${search}%`)
      const n = params.length
      where += ` AND (doctor_name ILIKE $${n} OR clinic_name ILIKE $${n} OR phone ILIKE $${n}
        OR email ILIKE $${n} OR evident_customer_code ILIKE $${n})`
    }
    const { rows } = await db.query(
      `SELECT ${LEAD_COLUMNS} FROM leads WHERE ${where} ORDER BY updated_at DESC NULLS LAST, created_at DESC`,
      params,
    )
    res.json(rows.map(withDisplay))
  } catch (err) { next(err) }
})

// POST /api/rep/leads — add a lead; it gets the next account number in the
// rep's series for its brand (if the series is set up) and the office is
// emailed so the Evident account can be created.
router.post('/leads', async (req, res, next) => {
  try {
    const b = req.body || {}
    const doctorName = clean(b.doctor_name)
    if (!doctorName) return res.status(400).json({ error: 'Doctor name is required' })
    if (!BRANDS.includes(b.brand)) return res.status(400).json({ error: 'Brand must be Aim Dental or Kings Highway' })

    const now = new Date()
    const values = {
      doctor_name: doctorName,
      clinic_name: clean(b.clinic_name),
      brand: b.brand,
      phone: clean(b.phone),
      email: clean(b.email),
      address: clean(b.address),
      notes: clean(b.notes),
      status: 'Lead',
      assigned_to: req.repId,
      created_via: 'rep_app',
      intent_level: 'Medium',
      estimated_value: 0,
      ai_score: scoreFromLead({ doctor_name: doctorName, phone: clean(b.phone), email: clean(b.email), estimated_value: 0 }),
      last_contacted_at: now,
      created_at: now,
      updated_at: now,
    }
    const cols = Object.keys(values)
    const lead = await inTransaction(async (q) => {
      const { rows: [row] } = await q.query(
        `INSERT INTO leads (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
        cols.map((c) => values[c]),
      )
      const numbered = await assignAccountNumber(q, row.id)
      return { ...row, evident_customer_code: numbered.code, numbered: numbered.reason === 'assigned' }
    })

    if (lead.numbered) await notifyNumberAssigned(lead, await repNameFor(req))
    delete lead.numbered
    res.status(201).json(withDisplay(lead))
  } catch (err) { next(err) }
})

// PUT /api/rep/leads/:id/status — move a lead. Won only marks it; it counts
// once Evident shows a case booked under its account number.
router.put('/leads/:id/status', async (req, res, next) => {
  try {
    const status = req.body && req.body.status
    if (!REP_LEAD_STATUSES.includes(status)) return res.status(400).json({ error: `Status must be one of: ${REP_LEAD_STATUSES.join(', ')}` })

    const result = await inTransaction(async (q) => {
      const { rows: [before] } = await q.query(
        'SELECT id, status, evident_customer_code, won_confirmed_at FROM leads WHERE id = $1 AND assigned_to = $2 FOR UPDATE',
        [req.params.id, req.repId],
      )
      if (!before) return { notFound: true }
      if (before.won_confirmed_at) return { locked: true }

      const leavingLead = before.status === 'Lead' && status !== 'Lead'
      const { rows: [row] } = await q.query(
        `UPDATE leads SET status = $1::text,
           won_marked_at = CASE WHEN $1::text = 'Won' THEN COALESCE(won_marked_at, NOW()) ELSE NULL END,
           last_contacted_at = CASE WHEN $3::boolean THEN NOW() ELSE last_contacted_at END,
           updated_at = NOW()
         WHERE id = $2 RETURNING *`,
        [status, req.params.id, leavingLead],
      )
      let numbered = false
      if (needsAccountNumber(status, before.evident_customer_code)) {
        const r = await assignAccountNumber(q, row.id)
        row.evident_customer_code = r.code
        numbered = r.reason === 'assigned'
      }
      if (before.status !== status) {
        await q.query(
          'INSERT INTO activities (entity_type, entity_id, type, description, created_by) VALUES ($1, $2, $3, $4, $5)',
          ['lead', row.id, 'status_change', `Status changed to ${status}`, req.user.id],
        )
      }
      return { row, numbered }
    })

    if (result.notFound) return res.status(404).json({ error: 'Lead not found' })
    if (result.locked) return res.status(409).json({ error: 'This doctor already has a case booked, so the status stays Won.' })
    if (result.numbered) await notifyNumberAssigned(result.row, await repNameFor(req))
    res.json(withDisplay(result.row))
  } catch (err) { next(err) }
})

// ── Home ────────────────────────────────────────────────────────────────────

const FOLLOW_UPS_SHOWN = 10

// GET /api/rep/home — the month's progress (the same bars as the daily rep
// email) and what needs the rep today.
router.get('/home', async (req, res, next) => {
  try {
    const rep = await repUserFor(req)
    if (!rep) return res.status(404).json({ error: 'Sales rep not found' })
    const today = todayEt()
    const staleWhere = `assigned_to = $1 AND COALESCE(is_archived, false) = false
      AND status NOT IN ('Won', 'Lost') AND COALESCE(last_contacted_at, created_at) < NOW() - interval '5 days'`
    const [progress, stale, staleCount, waiting, shipped] = await Promise.all([
      computeRepMonthProgress(rep.email, today),
      // The ones that most recently went quiet first: the warmest to pick up.
      db.query(
        `SELECT id, doctor_name, EXTRACT(DAY FROM NOW() - COALESCE(last_contacted_at, created_at))::int AS days
           FROM leads WHERE ${staleWhere}
          ORDER BY COALESCE(last_contacted_at, created_at) DESC LIMIT ${FOLLOW_UPS_SHOWN}`,
        [rep.id],
      ),
      db.query(`SELECT COUNT(*)::int AS total FROM leads WHERE ${staleWhere}`, [rep.id]),
      db.query(
        `SELECT id, doctor_name, EXTRACT(DAY FROM NOW() - won_marked_at)::int AS days
           FROM leads
          WHERE assigned_to = $1 AND status = 'Won' AND won_confirmed_at IS NULL
            AND won_marked_at < NOW() - interval '7 days'
          ORDER BY won_marked_at`,
        [rep.id],
      ),
      db.query(
        `SELECT cl.id AS client_id, cl.doctor_name, COUNT(DISTINCT e.case_id)::int AS count
           FROM case_status_events e
           JOIN cases c ON c.id = e.case_id
           JOIN clients cl ON cl.doctor_name = c.client_name
          WHERE cl.assigned_to = $1 AND e.to_status = 'Sent'
            AND e.status_date = (SELECT MAX(status_date) FROM case_status_events)
          GROUP BY cl.id, cl.doctor_name
          ORDER BY cl.doctor_name`,
        [rep.id],
      ),
    ])
    res.json({
      today,
      progress,
      billedThisMonth: progress.salesGoal ? progress.salesGoal.current_value : null,
      newDoctorsThisMonth: progress.doctorsGoal ? progress.doctorsGoal.current_value : null,
      followUpsTotal: staleCount.rows[0] ? staleCount.rows[0].total : 0,
      needsYou: buildNeedsYou({ staleLeads: stale.rows, waitingWon: waiting.rows, shipped: shipped.rows }),
    })
  } catch (err) { next(err) }
})

// ── Doctors and cases ───────────────────────────────────────────────────────
// A rep's doctors are the clients assigned to them; a case belongs to the
// doctor whose name it's filed under (cases.client_name = clients.doctor_name).

// GET /api/rep/doctors
router.get('/doctors', async (req, res, next) => {
  try {
    const { rows } = await db.query(
      `SELECT cl.id, cl.doctor_name, cl.clinic_name, cl.brand, cl.evident_customer_code, cl.phone, cl.email,
              COUNT(c.id) FILTER (WHERE c.status IS DISTINCT FROM 'Completed'
                AND c.evident_status IS DISTINCT FROM 'Closed' AND c.evident_status IS DISTINCT FROM 'Cancelled')::int AS open_cases,
              MAX(c.booked_on)::text AS last_booked_on
         FROM clients cl
         LEFT JOIN cases c ON c.client_name = cl.doctor_name
        WHERE cl.assigned_to = $1
        GROUP BY cl.id
        ORDER BY MAX(c.booked_on) DESC NULLS LAST, cl.doctor_name`,
      [req.repId],
    )
    res.json(rows)
  } catch (err) { next(err) }
})

// The rep's own doctor by id, or null (→ 404).
async function repDoctor(req, id) {
  const { rows } = await db.query(
    'SELECT id, doctor_name, clinic_name, brand, evident_customer_code, phone, email, address FROM clients WHERE assigned_to = $1 AND id = $2',
    [req.repId, id],
  )
  return rows[0] || null
}

// GET /api/rep/doctors/:id/cases — newest first, with Evident's four steps.
router.get('/doctors/:id/cases', async (req, res, next) => {
  try {
    const doctor = await repDoctor(req, req.params.id)
    if (!doctor) return res.status(404).json({ error: 'Doctor not found' })
    const { rows } = await db.query(
      `SELECT id, evident_case_number, patient, product, booked_on::text AS booked_on, ship_date::text AS ship_date,
              value, billed_value, evident_status, status
         FROM cases WHERE client_name = $1
        ORDER BY booked_on DESC NULLS LAST, created_at DESC`,
      [doctor.doctor_name],
    )
    res.json(rows.map(({ evident_status, status, ...c }) => ({
      ...c,
      step: publicStep(evident_status, status),
      on_hold: evident_status === 'Held',
    })))
  } catch (err) { next(err) }
})

module.exports = router
