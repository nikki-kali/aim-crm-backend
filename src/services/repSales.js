// Sales by date range for the sales rep app.
//
// "This month" totals come from Evident's per-rep month-to-date emails when
// they're available; any other range (and the per-doctor rows) is summed from
// the CRM's own case and billing records, with CRM_NOTE shown alongside.

const CRM_NOTE = "From the CRM's case records; may differ slightly from Evident's own per-rep totals."
const MAX_DAYS = 366

function badRequest(message) {
  const err = new Error(message)
  err.status = 400
  return err
}

const ISO = /^\d{4}-\d{2}-\d{2}$/
function validDate(s) {
  if (!ISO.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

// from/to as YYYY-MM-DD (New York dates). Missing ones mean this month to date.
function resolveRange(from, to, today) {
  const monthStart = `${today.slice(0, 7)}-01`
  const f = from || monthStart
  const t = to || today
  if (!validDate(f) || !validDate(t)) throw badRequest('Dates must look like 2026-12-01')
  if (f > t) throw badRequest('The start date is after the end date')
  const days = (Date.parse(`${t}T00:00:00Z`) - Date.parse(`${f}T00:00:00Z`)) / 86400000
  if (days > MAX_DAYS) throw badRequest('Pick a range of one year or less')
  return { from: f, to: t, isThisMonth: f === monthStart && t === today }
}

// To the cent; toPrecision first so 11.005 rounds up, not down to 11.00.
const round2 = (x) => Math.round(Number((Number(x) * 100).toPrecision(12))) / 100

function summarizeByDoctor(rows) {
  const by = new Map()
  for (const r of rows || []) by.set(r.doctor_name, (by.get(r.doctor_name) || 0) + (Number(r.amount) || 0))
  const byDoctor = [...by].map(([doctor_name, amount]) => ({ doctor_name, amount: round2(amount) }))
    .sort((a, b) => b.amount - a.amount || a.doctor_name.localeCompare(b.doctor_name))
  const total = round2([...by.values()].reduce((s, v) => s + v, 0))
  return { total, byDoctor }
}

module.exports = { CRM_NOTE, resolveRange, summarizeByDoctor, round2 }
