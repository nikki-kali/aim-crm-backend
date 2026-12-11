// Evident account numbers for new leads (sales rep app, migration v43).
//
// Each rep has a series per brand (rep_account_series: prefix like "A3" or
// "KH3", first number 101). A code is the prefix plus 3 digits ("A3101").
// The next number is the highest one already used anywhere in the series
// plus 1 — gaps are never filled, since a gap may be an Evident account the
// CRM hasn't seen yet. "Used" means the code appears in Evident's customer
// list, on a CRM doctor, on a case, or on another lead.

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function nextNumberInSeries(prefix, firstNumber, usedCodes) {
  const pattern = new RegExp(`^${escapeRegex(prefix)}(\\d{3})$`)
  let highest = firstNumber - 1
  for (const code of usedCodes || []) {
    const m = pattern.exec(String(code || '').trim().toUpperCase())
    if (!m) continue
    const n = Number(m[1])
    if (n >= firstNumber && n > highest) highest = n
  }
  const next = highest + 1
  if (next > 999) throw new Error(`Account number series ${prefix} is full`)
  return `${prefix}${String(next).padStart(3, '0')}`
}

const USED_CODES_SQL = `
  SELECT code FROM evident_customers WHERE code LIKE $1 || '%'
  UNION SELECT evident_customer_code FROM clients WHERE evident_customer_code LIKE $1 || '%'
  UNION SELECT evident_customer_code FROM cases WHERE evident_customer_code LIKE $1 || '%'
  UNION SELECT evident_customer_code FROM leads WHERE evident_customer_code LIKE $1 || '%'`

async function usedCodes(q, prefix) {
  const { rows } = await q.query(USED_CODES_SQL, [prefix])
  return rows.map((r) => r.code)
}

// Gives the lead the next number in its rep's series for its brand, if it
// doesn't have one. `q` must be a client inside an open transaction: the
// advisory lock (one per series) is held until that transaction ends, so two
// leads saved at the same moment can't take the same number. The unique index
// on leads.evident_customer_code backs that up; on a clash we re-read and try
// once more.
async function assignAccountNumber(q, leadId) {
  const { rows: [lead] } = await q.query(
    'SELECT id, assigned_to, brand, evident_customer_code FROM leads WHERE id = $1 FOR UPDATE',
    [leadId],
  )
  if (!lead) throw new Error(`Lead ${leadId} not found`)
  if (lead.evident_customer_code) return { code: lead.evident_customer_code, reason: 'already' }
  if (!lead.assigned_to) return { code: null, reason: 'no-rep' }

  const { rows: [series] } = await q.query(
    'SELECT prefix, first_number FROM rep_account_series WHERE user_id = $1 AND brand = $2',
    [lead.assigned_to, lead.brand],
  )
  if (!series) return { code: null, reason: 'no-series' }

  await q.query('SELECT pg_advisory_xact_lock(hashtext($1))', [series.prefix])

  for (let attempt = 0; ; attempt += 1) {
    const code = nextNumberInSeries(series.prefix, series.first_number, await usedCodes(q, series.prefix))
    await q.query('SAVEPOINT assign_account_number')
    try {
      const { rows: [saved] } = await q.query(
        'UPDATE leads SET evident_customer_code = $1, updated_at = NOW() WHERE id = $2 RETURNING evident_customer_code',
        [code, leadId],
      )
      await q.query('RELEASE SAVEPOINT assign_account_number')
      return { code: saved.evident_customer_code, reason: 'assigned' }
    } catch (err) {
      await q.query('ROLLBACK TO SAVEPOINT assign_account_number')
      if (err.code !== '23505' || attempt >= 1) throw err
    }
  }
}

module.exports = { nextNumberInSeries, assignAccountNumber }
