// One-off repair (user, 2026-12-12), from comparing Evident's emails with the CRM:
//  1. Cases filed under Evident's placeholder customer ("Dr. Evismart default
//     customer") that Evident has since moved to a real doctor are re-filed under
//     that doctor (the daily sync did not follow such moves before 2026-12-12).
//  2. The placeholder's own CRM record loses the real customer code it carried
//     (KH2110, Manville Dental's) and gets EVISMART.
//  3. Blank phone, email and address on CRM doctors are filled from Evident's
//     Customer Export copy (evident_customers). Nothing already there is changed.
//  4. Doctors with no rep get the one Evident names (Evident's 2026-12-10 Open
//     Cases and New Doctors emails): A1119 and A4151 James, KH2135 Yoel.
//  5. Held cases whose ship date Evident cleared lose the stale CRM date.
//  6. Revenue and case counts are recomputed for every doctor touched.
//
// usage: node scripts/repair-evident-doctors.js                  (dry run: prints the changes)
//        node scripts/repair-evident-doctors.js --apply <backup.json>  (writes; saves the old values first)
require('dotenv').config({ quiet: true })
const fs = require('fs')
const db = require('../src/config/db')
const { normalizeDoctorName } = require('../src/services/evidentCrmSync')
const { CLIENT_FOR_CODE, PROTECTED_CLIENTS } = require('../src/services/evidentCaseSync')

const PLACEHOLDER = 'Dr. Evismart default customer'
const REPS = [
  { code: 'A1119', email: 'james@aimdentallab.com' },
  { code: 'A4151', email: 'james@aimdentallab.com' },
  { code: 'KH2135', email: 'yoel@khdentallab.com' },
]
// Open Cases - AIM CRM, 2026-12-10: held, Last (Shipping) empty.
const HELD_NO_SHIP = ['9920', '10522', '10536', '10761', '10766']

async function plan(q) {
  const { rows: clients } = await q.query('SELECT id, doctor_name, evident_customer_code, phone, email, address, assigned_to FROM clients')
  const { rows: ev } = await q.query('SELECT code, name, street, area, city, state, zip, phone, mobile, emails FROM evident_customers')
  const evByCode = new Map(ev.map((e) => [e.code, e]))

  // 1. placeholder cases with a real code
  const { rows: stuck } = await q.query(
    `SELECT id, evident_case_number ref, evident_customer_code code, client_name, value::float value FROM cases
     WHERE client_name = $1 AND evident_customer_code IS NOT NULL AND evident_customer_code <> 'EVISMART'`, [PLACEHOLDER])
  const refile = [], unresolved = []
  for (const c of stuck) {
    let target = CLIENT_FOR_CODE[c.code]
    if (!target) {
      const withCode = clients.filter((x) => x.evident_customer_code === c.code && x.doctor_name !== PLACEHOLDER)
      const e = evByCode.get(c.code)
      target = withCode.length === 1 ? withCode[0].doctor_name
        : (withCode.find((x) => e && normalizeDoctorName(x.doctor_name) === normalizeDoctorName(e.name)) || {}).doctor_name
    }
    if (target) refile.push({ ...c, target })
    else unresolved.push(c)
  }

  // 2. the placeholder's code
  const placeholderCode = clients.filter((c) => c.doctor_name === PLACEHOLDER && c.evident_customer_code && c.evident_customer_code !== 'EVISMART')

  // 3. contacts
  const contacts = []
  for (const c of clients) {
    const e = c.doctor_name !== PLACEHOLDER && evByCode.get(c.evident_customer_code)
    if (!e) continue
    const phone = e.phone || e.mobile || ''
    const email = ((e.emails || []).find((x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(x).trim())) || '').trim().toLowerCase()
    const address = [e.street, e.area, e.city, [e.state, e.zip].filter(Boolean).join(' ')].map((x) => String(x || '').trim()).filter(Boolean).join(', ')
    const set = {}
    if (!String(c.phone || '').trim() && phone) set.phone = phone
    if (!String(c.email || '').trim() && email) set.email = email
    if (!String(c.address || '').trim() && address) set.address = address
    if (Object.keys(set).length) contacts.push({ id: c.id, doctor_name: c.doctor_name, code: c.evident_customer_code, before: { phone: c.phone, email: c.email, address: c.address }, set })
  }

  // 4. reps
  const reps = []
  for (const r of REPS) {
    const { rows: [u] } = await q.query('SELECT id, name FROM users WHERE email = $1', [r.email])
    if (!u) continue
    for (const c of clients) if (c.evident_customer_code === r.code && !c.assigned_to && c.doctor_name !== PLACEHOLDER) reps.push({ id: c.id, doctor_name: c.doctor_name, code: r.code, repId: u.id, rep: u.name })
  }

  // 5. held cases
  const { rows: held } = await q.query(
    `SELECT id, evident_case_number ref, client_name, ship_date::text ship_date FROM cases
     WHERE evident_case_number = ANY($1) AND evident_status = 'Held' AND ship_date IS NOT NULL`, [HELD_NO_SHIP])

  return { refile, unresolved, placeholderCode, contacts, reps, held }
}

function print(p) {
  const byTarget = {}
  for (const c of p.refile) { const k = `${c.code} -> ${c.target}`; byTarget[k] = byTarget[k] || { n: 0, v: 0 }; byTarget[k].n++; byTarget[k].v += c.value || 0 }
  console.log(`\n1. Re-file ${p.refile.length} cases ($${p.refile.reduce((n, c) => n + (c.value || 0), 0).toFixed(2)}) from "${PLACEHOLDER}":`)
  for (const [k, x] of Object.entries(byTarget)) console.log(`   ${x.n} cases, $${x.v.toFixed(2)}: ${k}`)
  if (p.unresolved.length) console.log(`   left alone (no single CRM doctor for the code): ${p.unresolved.map((c) => `${c.ref} ${c.code}`).join(', ')}`)
  console.log(`\n2. Placeholder record's code: ${p.placeholderCode.map((c) => `${c.evident_customer_code} -> EVISMART`).join(', ') || 'nothing to change'}`)
  const n = (f) => p.contacts.filter((c) => c.set[f]).length
  console.log(`\n3. Contact info for ${p.contacts.length} doctors: ${n('phone')} phones, ${n('email')} emails, ${n('address')} addresses`)
  for (const c of p.contacts.slice(0, 8)) console.log(`   ${c.code} ${c.doctor_name}: ${JSON.stringify(c.set)}`)
  console.log(`\n4. Reps: ${p.reps.map((r) => `${r.doctor_name} [${r.code}] -> ${r.rep}`).join('; ') || 'nothing to change'}`)
  console.log(`\n5. Held cases losing a stale ship date: ${p.held.map((h) => `${h.ref} ${h.client_name} (${h.ship_date})`).join('; ') || 'none'}`)
}

async function apply(p, backupPath) {
  fs.writeFileSync(backupPath, JSON.stringify({ takenAt: new Date().toISOString(), ...p }, null, 1))
  console.log(`\nBackup of the old values: ${backupPath}`)
  const client = await db.connect()
  const touched = new Set()
  try {
    await client.query('BEGIN')
    for (const c of p.refile) {
      await client.query(`UPDATE cases SET client_name = $1, brand = $2, updated_at = NOW() WHERE id = $3 AND client_name = $4`,
        [c.target, /^KH/i.test(c.code) ? 'Kings Highway' : 'Aim Dental', c.id, PLACEHOLDER])
      touched.add(c.target)
    }
    if (p.refile.length) touched.add(PLACEHOLDER)
    for (const c of p.placeholderCode) await client.query(`UPDATE clients SET evident_customer_code = 'EVISMART', updated_at = NOW() WHERE id = $1`, [c.id])
    for (const c of p.contacts) {
      await client.query(
        `UPDATE clients SET
           phone = CASE WHEN COALESCE(phone,'') = '' AND $2::text IS NOT NULL THEN $2 ELSE phone END,
           email = CASE WHEN COALESCE(email,'') = '' AND $3::text IS NOT NULL THEN $3 ELSE email END,
           address = CASE WHEN COALESCE(address,'') = '' AND $4::text IS NOT NULL THEN $4 ELSE address END,
           updated_at = NOW()
         WHERE id = $1`, [c.id, c.set.phone || null, c.set.email || null, c.set.address || null])
    }
    for (const r of p.reps) await client.query('UPDATE clients SET assigned_to = $1, updated_at = NOW() WHERE id = $2 AND assigned_to IS NULL', [r.repId, r.id])
    for (const h of p.held) await client.query(`UPDATE cases SET ship_date = NULL, updated_at = NOW() WHERE id = $1 AND evident_status = 'Held'`, [h.id])
    // Same recompute as services/clientRevenue.js syncClientRevenue, in this transaction.
    for (const name of touched) {
      if (PROTECTED_CLIENTS.has(name)) continue
      await client.query(
        `UPDATE clients cl SET total_revenue = sub.v, case_count = sub.n, updated_at = NOW()
         FROM (SELECT COALESCE(SUM(value),0) v, COUNT(*) n FROM cases WHERE client_name = $1) sub WHERE cl.doctor_name = $1`, [name])
    }
    await client.query('COMMIT')
    console.log(`Applied. Revenue recomputed for ${touched.size} doctors.`)
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

;(async () => {
  const p = await plan(db)
  print(p)
  if (process.argv[2] === '--apply') {
    if (!process.argv[3]) throw new Error('give a path for the backup file')
    await apply(p, process.argv[3])
  } else {
    console.log('\nDry run: nothing written. Add --apply <backup.json> to write.')
  }
  await db.end()
})().catch((e) => { console.error(e); process.exit(1) })
