// Evident's customer list (Reports > Customer Export, "Export as Microsoft
// Excel", which is really an HTML table). See scripts/import-evident-customers.js.
const { parseTable } = require('./evidentReport/parseEvident')

const HEADERS = ['Code', 'Status', 'Title', 'Forename', 'Surname', 'Business', 'Street', 'Area', 'City', 'State', 'Zip', 'Phone', 'Mobile', 'Fax', 'Email']
const TEST_ACCOUNT = 'A10101'

// One Email cell can hold several addresses ("a@x.com; b@y.com").
function emailsIn(cell) {
  const found = String(cell || '').match(/[^\s;,<>"'()]+@[^\s;,<>"'()]+\.[A-Za-z]{2,}/g) || []
  return [...new Set(found.map((e) => e.toLowerCase()))]
}

const clean = (v) => {
  const s = String(v == null ? '' : v).replace(/^"|"$/g, '').trim()
  return s || null
}

// -> [{ code, status, name, business, street, area, city, state, zip, phone, mobile, fax, emails }]
// Throws if the columns are not exactly the expected ones (a changed export
// must not be loaded into the wrong fields).
function parseCustomerExport(html) {
  const head = (String(html).match(/<tr[^>]*>\s*((?:<th[^>]*>[^<]*)+)/i) || [])[1] || ''
  const got = head.split(/<th[^>]*>/i).slice(1).map((h) => h.trim())
  if (got.join('|') !== HEADERS.join('|')) throw new Error(`Unexpected Customer Export columns: ${got.join(', ') || 'none'}`)
  const table = parseTable(html)
  // The header row uses <th>, so parseTable takes the first customer as its header.
  const rows = table ? [table.headers, ...table.rows] : []
  const out = []
  const seen = new Set()
  for (const r of rows) {
    const code = clean(r[0])
    if (!code || code === TEST_ACCOUNT) continue
    if (seen.has(code)) throw new Error(`Customer code ${code} appears twice`)
    seen.add(code)
    const name = [r[2], r[3], r[4]].map(clean).filter(Boolean).join(' ') || null
    out.push({
      code, status: clean(r[1]), name, business: clean(r[5]),
      street: clean(r[6]), area: clean(r[7]), city: clean(r[8]), state: clean(r[9]), zip: clean(r[10]),
      phone: clean(r[11]), mobile: clean(r[12]), fax: clean(r[13]), emails: emailsIn(r[14]),
    })
  }
  return out
}

module.exports = { parseCustomerExport, emailsIn, HEADERS, TEST_ACCOUNT }
