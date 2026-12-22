// First case -> Brevo (user, 2026-12-22). After each real morning sync, every
// Evident account whose first case in the CRM was booked recently is added to
// the media@ Brevo account: its brand's main list (AIM DENTAL LAB CONTACTS #4,
// KH DENTAL LAB CONTACTS #6) and that brand's "first case" list. A Brevo
// automation on the first-case list sends the "Book and Track Online" email,
// so Brevo (not the CRM) does the sending, once per contact, and skips anyone
// unsubscribed or blocklisted.
//
// "First case" = the account's earliest booked case in the CRM. Case history
// starts 2026-06-26, so a client who last sent a case before then counts as
// new when they come back; the user accepted that (the email suits them too).
//
// Uses BREVO_CLIENTS_API_KEY (media@ account, Contacts access only), not
// BREVO_API_KEY, which belongs to a different Brevo account (the website
// newsletter). Gated by FIRST_CASE_BREVO_ENABLED='true'. A brand is skipped,
// and retried next morning, until its first-case list ID is set.
const db = require('../config/db')

const BREVO_BASE = 'https://api.brevo.com/v3'
// Accounts whose first case is before this were handled by hand (the Dec 22
// import of Evident's new-client emails). Never reach back past it.
const START_DATE = '2026-12-22'
// A first case stays eligible this many days, so a missed morning, a late
// email address or a list ID set a few days late still catches it.
const WINDOW_DAYS = 21
// Addresses that are not the client's own: our staff and fax-to-email gateways.
const EXCLUDED_DOMAINS = ['aimdentallab.com', 'khdentallab.com', 'emailyourfax.com']

const enabled = () => process.env.FIRST_CASE_BREVO_ENABLED === 'true' && Boolean(process.env.BREVO_CLIENTS_API_KEY)

const brandOf = (code) => (/^KH/i.test(String(code || '')) ? 'KH' : 'AIM')

function listIds(env = process.env) {
  const n = (v) => (v && /^\d+$/.test(String(v).trim()) ? Number(v) : null)
  return {
    AIM: { main: n(env.BREVO_AIM_LIST_ID) || 4, firstCase: n(env.BREVO_AIM_FIRST_CASE_LIST_ID) },
    KH: { main: n(env.BREVO_KH_LIST_ID) || 6, firstCase: n(env.BREVO_KH_FIRST_CASE_LIST_ID) },
  }
}

// Every usable address in the given cells, lower-cased, de-duplicated, minus
// our own domains and fax gateways.
function cleanEmails(values) {
  const out = []
  for (const v of values || []) {
    for (const part of String(v == null ? '' : v).split(/[\s,;/]+/)) {
      const e = part.trim().toLowerCase().replace(/^mailto:/, '')
      if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(e)) continue
      const domain = e.split('@')[1]
      if (EXCLUDED_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) continue
      if (!out.includes(e)) out.push(e)
    }
  }
  return out
}

const addDays = (date, n) => {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

// Accounts whose first booked case falls in the window and that were not
// added yet, with every email the CRM and Evident's customer export hold.
async function findFirstCases(today, query = (s, p) => db.query(s, p)) {
  let from = addDays(today, -WINDOW_DAYS)
  if (from < START_DATE) from = START_DATE
  const { rows } = await query(
    `WITH firsts AS (
       SELECT evident_customer_code AS code, MIN(booked_on) AS first_booked
       FROM cases
       WHERE evident_customer_code IS NOT NULL AND booked_on IS NOT NULL
       GROUP BY 1)
     SELECT f.code, f.first_booked::text AS first_booked,
       COALESCE((SELECT MIN(cl.doctor_name) FROM clients cl WHERE cl.evident_customer_code = f.code),
                (SELECT MIN(ec.name) FROM evident_customers ec WHERE ec.code = f.code), '') AS name,
       ARRAY(SELECT cl.email FROM clients cl WHERE cl.evident_customer_code = f.code AND COALESCE(cl.email,'') <> '') AS client_emails,
       COALESCE((SELECT ec.emails FROM evident_customers ec WHERE ec.code = f.code LIMIT 1), ARRAY[]::text[]) AS evident_emails
     FROM firsts f
     WHERE f.first_booked >= $1::date AND f.first_booked <= $2::date
       AND UPPER(f.code) <> 'EVISMART'
       AND NOT EXISTS (SELECT 1 FROM first_case_brevo b WHERE b.code = f.code)
     ORDER BY f.first_booked, f.code`,
    [from, today])
  return rows.map((r) => ({
    code: r.code, firstBooked: r.first_booked, name: r.name, brand: brandOf(r.code),
    emails: cleanEmails([...(r.client_emails || []), ...(r.evident_emails || [])]),
  }))
}

// Adds (or, if already in Brevo, updates) one contact onto the given lists.
// Only listIds are sent, so existing attributes are never overwritten and a
// blocklisted contact stays blocklisted.
async function addToBrevo(email, ids, { fetchImpl = fetch, apiKey = process.env.BREVO_CLIENTS_API_KEY } = {}) {
  const res = await fetchImpl(`${BREVO_BASE}/contacts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', accept: 'application/json', 'api-key': apiKey },
    body: JSON.stringify({ email, listIds: ids, updateEnabled: true }),
  })
  if (res.ok) return res.status === 201 ? 'new' : 'existing'
  const body = await res.json().catch(() => ({}))
  const err = new Error(`Brevo ${res.status}: ${body.message || body.code || 'request failed'}`)
  err.status = res.status
  throw err
}

// The morning run. Returns { added: [...], waiting: [...], failed: [...] }.
// An account is recorded in first_case_brevo once all its emails are in, so it
// is never added twice; one with no email yet, or whose brand has no
// first-case list yet, is left for the next morning.
async function pushFirstCases({ today, apply = true, query = (s, p) => db.query(s, p), add = addToBrevo, env = process.env } = {}) {
  const ids = listIds(env)
  const result = { added: [], waiting: [], failed: [] }
  for (const acc of await findFirstCases(today, query)) {
    const lists = ids[acc.brand]
    if (!lists.firstCase) { result.waiting.push({ ...acc, why: `no ${acc.brand} first-case list set yet` }); continue }
    if (!acc.emails.length) { result.waiting.push({ ...acc, why: 'no email on file' }); continue }
    if (!apply) { result.added.push({ ...acc, outcome: 'would add' }); continue }
    const outcomes = []
    let error = null
    for (const email of acc.emails) {
      try {
        outcomes.push(`${email} (${await add(email, [lists.main, lists.firstCase])})`)
      } catch (err) {
        error = err
        break
      }
    }
    if (error) {
      result.failed.push({ ...acc, why: error.message, done: outcomes })
      if (error.status === 401 || error.status === 403) break // bad key or IP: every call would fail
      continue
    }
    await query(
      `INSERT INTO first_case_brevo (code, brand, first_booked, emails, list_ids)
       VALUES ($1, $2, $3::date, $4, $5) ON CONFLICT (code) DO NOTHING`,
      [acc.code, acc.brand, acc.firstBooked, acc.emails, [lists.main, lists.firstCase]])
    result.added.push({ ...acc, outcome: outcomes.join(', ') })
  }
  return result
}

const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

// A short note to media@ when anything was added or went wrong; null when
// there is nothing worth an email (only accounts still waiting).
function buildSummaryEmail(result, today) {
  if (!result.added.length && !result.failed.length) return null
  const row = (a, extra) => `<tr><td style="padding:4px 8px;border-bottom:1px solid #e5eef2">${esc(a.code)}</td><td style="padding:4px 8px;border-bottom:1px solid #e5eef2">${esc(a.name)}</td><td style="padding:4px 8px;border-bottom:1px solid #e5eef2">${esc(a.firstBooked)}</td><td style="padding:4px 8px;border-bottom:1px solid #e5eef2">${esc(extra)}</td></tr>`
  const table = (title, items, extra) => items.length ? `<h3 style="margin:16px 0 6px;font:600 15px Arial;color:#207290">${title}</h3>
    <table style="border-collapse:collapse;font:13px Arial"><tr style="background:#06babe;color:#fff"><th style="padding:4px 8px;text-align:left">Account</th><th style="padding:4px 8px;text-align:left">Name</th><th style="padding:4px 8px;text-align:left">First case</th><th style="padding:4px 8px;text-align:left">${extra}</th></tr>
    ${items.map((a) => row(a, a.outcome || a.why)).join('')}</table>` : ''
  const keyProblem = result.failed.some((f) => /Brevo 40[13]/.test(f.why))
  return {
    subject: result.failed.length
      ? `First-case Brevo sync: ${result.failed.length} not added${keyProblem ? ' (Brevo key or IP refused)' : ''} (${today})`
      : `First-case Brevo sync: ${result.added.length} added (${today})`,
    html: `<div style="font:14px/1.5 Arial;color:#0f2b3a">
      <p>These accounts sent their first case and were added to Brevo (their brand's main list and its first-case list, which sends the Book and Track Online email).</p>
      ${table('Added', result.added, 'Emails')}
      ${table('Not added', result.failed, 'Problem')}
      ${keyProblem ? '<p style="color:#b42318">Brevo refused the CRM\'s key. Check the "AIM CRM server - first case emails" key in the media@ Brevo account (it expires Dec 22, 2027, or after 90 days unused) and the authorised IPs.</p>' : ''}
      ${result.waiting.length ? `<p style="color:#555">Still waiting (no email on file, or no first-case list set): ${esc(result.waiting.map((w) => `${w.code} (${w.why})`).join('; '))}</p>` : ''}
    </div>`,
  }
}

// Read-only check that the key works and which lists it sees.
async function checkKey({ fetchImpl = fetch, apiKey = process.env.BREVO_CLIENTS_API_KEY } = {}) {
  if (!apiKey) return { ok: false, error: 'BREVO_CLIENTS_API_KEY is not set' }
  const res = await fetchImpl(`${BREVO_BASE}/contacts/lists?limit=50`, { headers: { accept: 'application/json', 'api-key': apiKey } })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) return { ok: false, status: res.status, error: body.message || body.code || 'request failed' }
  return { ok: true, lists: (body.lists || []).map((l) => ({ id: l.id, name: l.name, contacts: l.uniqueSubscribers ?? l.totalSubscribers })) }
}

module.exports = { enabled, brandOf, listIds, cleanEmails, findFirstCases, addToBrevo, pushFirstCases, buildSummaryEmail, checkKey, START_DATE, WINDOW_DAYS }
