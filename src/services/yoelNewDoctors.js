// Yoel Klein's new doctors, counted from the CRM (user, 2026-12-15: show his
// progress on the WhatsApp post). Evident sends no "New Doctors - Yoel" email,
// so until it does this stands in for it, with the same rule as James's and
// William's: an account is new in the month of its first booking.
//
// His accounts are the CRM clients assigned to him. The CRM's case history
// starts 26 June 2026, so an account whose last case was before that would
// count as new when it returns. An office with several Evident accounts
// (Harbor Dental) is one doctor, new only with the first case of any of them.
const db = require('../config/db')
const { SCANNER_DOCTORS } = require('./evidentReport/scannerDoctors')
const { repKeyFromSalesperson } = require('./evidentReport/parseEvident')
const { doctorDisplayName } = require('./evidentReport/evidentDay')
const { YOEL_EMAIL } = require('./yoelDoctorFollowup')

const OFFICES = SCANNER_DOCTORS.filter((d) => Array.isArray(d.codes) && d.codes.length > 1)
const officeOf = (code) => OFFICES.find((o) => o.codes.includes(code))

const nextDay = (iso) => {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}
const previousMonth = (iso) => {
  const d = new Date(`${iso.slice(0, 7)}-01T00:00:00Z`)
  d.setUTCMonth(d.getUTCMonth() - 1)
  return d.toISOString().slice(0, 7)
}
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim()

// { current, previous, source: 'crm' } as of `dateStr`, or null when it can't
// be known. The morning sync runs after the first WhatsApp tries, so when only
// `dateStr` itself is not in the CRM yet, that day comes from its Daily
// Booking Report: `bookingRows(dateStr)` gives its rows ({ customerCode,
// customerName, salesperson }), or null when that email is not here.
async function yoelNewDoctorsFromCrm(dateStr, { bookingRows, appliedDates, query = (sql, params) => db.query(sql, params) }) {
  // Required here: the job loads most of the services, this one's callers included.
  const { pendingDates, appliedDates: readApplied } = require('../jobs/evidentCrmSync')
  const pending = pendingDates(nextDay(dateStr), await (appliedDates || readApplied)())
  if (pending.some((d) => d < dateStr)) return null
  const dayRows = pending.length ? await bookingRows(dateStr) : []
  if (!dayRows) return null

  const { rows: clients } = await query(
    `SELECT cl.doctor_name AS name, cl.evident_customer_code AS code
     FROM clients cl JOIN users u ON u.id = cl.assigned_to AND u.email = $1
     ORDER BY cl.doctor_name`,
    [YOEL_EMAIL],
  )
  // One entry per account: { code, name, codes, names, first, cases }.
  const accounts = new Map()
  const accountFor = (code, name) => {
    const office = code ? officeOf(code) : null
    const key = office ? office.code : code || `name:${name}`
    if (!accounts.has(key)) accounts.set(key, { code: code || '', name: office ? office.name : clean(name), codes: office ? office.codes : code ? [code] : [], names: new Set(), first: null, cases: 0 })
    return accounts.get(key)
  }
  for (const c of clients) accountFor(c.code, c.name).names.add(c.name)
  for (const r of dayRows) {
    if (r.customerCode && repKeyFromSalesperson(r.salesperson) === 'yoel') accountFor(r.customerCode, doctorDisplayName(r.customerName))
  }

  const all = [...accounts.values()]
  const { rows: firsts } = await query(
    `SELECT evident_customer_code AS code,
            CASE WHEN evident_customer_code IS NULL THEN client_name END AS client_name,
            MIN(COALESCE(booked_on, created_at::date))::text AS first, COUNT(*) AS cases
     FROM cases
     WHERE (evident_customer_code = ANY($1::text[]) OR (evident_customer_code IS NULL AND client_name = ANY($2::text[])))
       AND COALESCE(booked_on, created_at::date) <= $3::date
     GROUP BY 1, 2`,
    [all.flatMap((a) => a.codes), all.flatMap((a) => [...a.names]), dateStr],
  )
  const add = (a, first, cases) => {
    if (!a.first || first < a.first) a.first = first
    a.cases += cases
  }
  for (const f of firsts) {
    for (const a of all) if (f.code ? a.codes.includes(f.code) : a.names.has(f.client_name)) add(a, String(f.first).slice(0, 10), Number(f.cases) || 0)
  }
  for (const r of dayRows) {
    const a = r.customerCode && all.find((x) => x.codes.includes(r.customerCode))
    if (a) add(a, dateStr, 1)
  }

  const inMonth = (ym) => all
    .filter((a) => a.first && a.first.startsWith(ym))
    .sort((a, b) => (a.first < b.first ? -1 : a.first > b.first ? 1 : 0))
    .map((a) => ({ code: a.code, name: a.name, firstCase: a.first, firstCaseIso: a.first, cases: a.cases }))
  return { current: inMonth(dateStr.slice(0, 7)), previous: inMonth(previousMonth(dateStr)), source: 'crm' }
}

module.exports = { yoelNewDoctorsFromCrm }
