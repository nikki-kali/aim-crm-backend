// Loads Evident's Customer Export into evident_customers (migration v40).
// Dry run by default; --apply writes. Every customer in the file is inserted
// or refreshed (the table mirrors Evident); customers missing from the file
// are left as they are and listed.
//
//   node scripts/import-evident-customers.js "<path to Report…xls>" [--apply]
require('dotenv').config({ quiet: true })
const fs = require('fs')
const path = require('path')
const db = require('../src/config/db')
const { parseCustomerExport } = require('../src/services/evidentCustomers')

async function main() {
  const file = process.argv[2]
  const apply = process.argv.includes('--apply')
  if (!file || !fs.existsSync(file)) throw new Error('Give the Customer Export file as the first argument')
  const customers = parseCustomerExport(fs.readFileSync(file, 'utf8'))
  const withEmail = customers.filter((c) => c.emails.length).length
  const withPhone = customers.filter((c) => c.phone || c.mobile).length
  console.log(`${customers.length} customers (test account left out): ${withEmail} with an email, ${withPhone} with a phone or mobile`)

  const existing = await db.query('SELECT code FROM evident_customers').then((r) => r.rows, (err) => {
    if (err.code === '42P01' && !apply) return [] // table not created yet (dry run before migration v40)
    throw err
  })
  const inFile = new Set(customers.map((c) => c.code))
  const have = new Set(existing.map((r) => r.code))
  console.log(`new: ${customers.filter((c) => !have.has(c.code)).length}, refreshed: ${customers.filter((c) => have.has(c.code)).length}`)
  const gone = existing.filter((r) => !inFile.has(r.code)).map((r) => r.code)
  if (gone.length) console.log(`in the table but not in this file (left as they are): ${gone.join(', ')}`)

  const { rows: cov } = await db.query(
    `SELECT count(*) FILTER (WHERE evident_status IS NULL OR evident_status NOT IN ('Sent','Cancelled','Closed')) AS open,
            count(*) FILTER (WHERE (evident_status IS NULL OR evident_status NOT IN ('Sent','Cancelled','Closed'))
                             AND evident_customer_code = ANY($1)) AS covered
     FROM cases WHERE case_number LIKE 'EVD-%'`,
    [customers.filter((c) => c.emails.length || c.phone || c.mobile).map((c) => c.code)]
  )
  console.log(`open Evident cases whose practice has an email or phone in this file: ${cov[0].covered} of ${cov[0].open}`)

  if (!apply) { console.log('Dry run: nothing written. Add --apply to write.'); return }
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    for (const c of customers) {
      await client.query(
        `INSERT INTO evident_customers (code, status, name, business, street, area, city, state, zip, phone, mobile, fax, emails, source_file, synced_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())
         ON CONFLICT (code) DO UPDATE SET status=EXCLUDED.status, name=EXCLUDED.name, business=EXCLUDED.business,
           street=EXCLUDED.street, area=EXCLUDED.area, city=EXCLUDED.city, state=EXCLUDED.state, zip=EXCLUDED.zip,
           phone=EXCLUDED.phone, mobile=EXCLUDED.mobile, fax=EXCLUDED.fax, emails=EXCLUDED.emails,
           source_file=EXCLUDED.source_file, synced_at=NOW()`,
        [c.code, c.status, c.name, c.business, c.street, c.area, c.city, c.state, c.zip, c.phone, c.mobile, c.fax, c.emails, path.basename(file)]
      )
    }
    await client.query('COMMIT')
    console.log(`Written: ${customers.length} customers.`)
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

main().catch((err) => { console.error(err.message); process.exitCode = 1 }).finally(() => db.end())
