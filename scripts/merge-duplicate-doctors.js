// One-off (user, 2026-12-12): merges CRM doctor records that are the same Evident
// customer (same customer code; Evident's Customer Export lists the two names as
// that customer's name and business, or they are the same doctor spelled two
// ways). Not merged: records under one code that are different doctors
// (KH2102 Robert / Anna Adler, A1295 Jeffery / Alan Zambito, A1188 Interfaith
// clinic / Dr. Farid Ardestani).
//
// For each pair the "drop" record's cases, converted leads, activities, tasks,
// notifications and workflow enrollments move to the "keep" record; the keep
// record's blank fields are filled from the drop record; a note records the
// merge; the drop record is deleted; revenue and case count are recomputed.
//
// usage: node scripts/merge-duplicate-doctors.js                    (dry run)
//        node scripts/merge-duplicate-doctors.js --apply <backup.json>
require('dotenv').config({ quiet: true })
const fs = require('fs')
const db = require('../src/config/db')

const PAIRS = [ // [code, keep id, drop id]
  ['A1119', 'ca991c2c-e78f-4f57-b282-1c96d3fcbf7b', 'ccbe994a-5ad1-461e-883d-4ab9ed36bce2'], // Dr. Idelle Brand <- DR. I. BRAND
  ['A1229', '4b71b274-cc1f-48c9-8ac4-eb183d2eecf7', 'bc5b5524-93be-4912-9cf0-9be768a3edcb'], // Dr. Rita Nulud <- Dr. Rita Nulud (same name twice)
  ['A4151', '441d3037-a1d1-43ae-b2a9-10eac44858a6', '54f4c999-e9c8-471b-8694-11a544a93c96'], // Domino Dental <- "Dr."
  ['KH2110', '49bd29f4-64ef-4d35-9e09-e1cf8737225b', 'd4d1e1e4-4227-40ca-9043-95077de5b3b6'], // Manville Dental <- Manville Manville Dental
  ['KH2454', '14dc68ff-9fa6-46e4-93ad-b371877e7d8b', 'f04f7fb4-0f10-41eb-bb89-bb928251c378'], // NEW YORK DENTAL HEALTH 2202 <- NY Dental Health
  ['A1151', '58f3baf3-4c2b-4e47-8d3c-3d40193a949a', 'a21cad75-402a-44b8-8c1b-209eda65ffaa'], // Decatur Family & Cosmetic Dentistry <- DR DAVID B. FRANKEL DMD
  ['KH2216', 'a0e0ac64-7eed-4aa1-851d-d9d0dfce9a63', '16f75785-8251-4135-b032-f49d1d3cce5d'], // JODAL DENTAL <- Dr. Haddad
  ['KH2217', '3c9a477b-56d0-494a-9498-229c07fe0b2f', 'f6f5891f-ca96-47bc-ae70-7204954f0e2c'], // Dr. Abe Husney <- HARBOR DENTAL
]
const FILL = ['phone', 'email', 'address', 'clinic_name', 'assigned_to', 'original_lead_id', 'clinic_id', 'referral_source', 'lead_source', 'brand']
const LINKS = ['activities', 'tasks', 'eos_notifications', 'workflow_enrollments']

async function plan(q) {
  const out = []
  for (const [code, keepId, dropId] of PAIRS) {
    const { rows } = await q.query('SELECT * FROM clients WHERE id = ANY($1)', [[keepId, dropId]])
    const keep = rows.find((r) => r.id === keepId)
    const drop = rows.find((r) => r.id === dropId)
    if (!keep || !drop) { out.push({ code, missing: true }); continue }
    if (keep.evident_customer_code !== code || drop.evident_customer_code !== code) throw new Error(`${code}: records no longer hold that code`)
    if (keep.assigned_to && drop.assigned_to && keep.assigned_to !== drop.assigned_to) throw new Error(`${code}: the two records have different reps`)
    const { rows: [c] } = await q.query('SELECT COUNT(*)::int n FROM cases WHERE client_name = $1', [drop.doctor_name])
    const links = {}
    for (const t of LINKS) links[t] = (await q.query(`SELECT COUNT(*)::int n FROM ${t} WHERE entity_type = 'client' AND entity_id::text = $1`, [dropId])).rows[0].n
    const { rows: [l] } = await q.query('SELECT COUNT(*)::int n FROM leads WHERE converted_to_client_id::text = $1', [dropId])
    const fill = Object.fromEntries(FILL.filter((f) => (keep[f] == null || keep[f] === '') && drop[f] != null && drop[f] !== '').map((f) => [f, drop[f]]))
    out.push({ code, keep, drop, cases: keep.doctor_name === drop.doctor_name ? 0 : c.n, leads: l.n, links, fill })
  }
  return out
}

function print(p) {
  for (const m of p) {
    if (m.missing) { console.log(`${m.code}: already merged (a record is gone)`); continue }
    const links = Object.entries(m.links).filter(([, n]) => n).map(([t, n]) => `${n} ${t}`)
    console.log(`${m.code}: keep "${m.keep.doctor_name}" <- "${m.drop.doctor_name}": ${m.cases} cases, ${m.leads} leads${links.length ? ', ' + links.join(', ') : ''}` +
      `${Object.keys(m.fill).length ? `; fills ${Object.keys(m.fill).join(', ')}` : ''}`)
  }
}

async function apply(p, backupPath) {
  fs.writeFileSync(backupPath, JSON.stringify({ takenAt: new Date().toISOString(), merges: p }, null, 1))
  console.log(`\nBackup of both records of each pair: ${backupPath}`)
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    for (const m of p) {
      if (m.missing) continue
      const { keep, drop } = m
      if (keep.doctor_name !== drop.doctor_name) await client.query('UPDATE cases SET client_name = $1, updated_at = NOW() WHERE client_name = $2', [keep.doctor_name, drop.doctor_name])
      await client.query('UPDATE leads SET converted_to_client_id = $1 WHERE converted_to_client_id = $2', [keep.id, drop.id])
      for (const t of LINKS) await client.query(`UPDATE ${t} SET entity_id = $1 WHERE entity_type = 'client' AND entity_id = $2`, [keep.id, drop.id])
      const note = `Merged 2026-12-12 with duplicate record "${drop.doctor_name}" (same Evident customer ${m.code}).` +
        (drop.notes && drop.notes !== keep.notes ? `\nNotes from that record:\n${drop.notes}` : '')
      const sets = Object.keys(m.fill).map((f, i) => `${f} = $${i + 3}`)
      await client.query(
        `UPDATE clients SET ${[...sets, `notes = CASE WHEN COALESCE(notes,'') = '' THEN $2 ELSE notes || E'\\n\\n' || $2 END`, 'updated_at = NOW()'].join(', ')} WHERE id = $1`,
        [keep.id, note, ...Object.values(m.fill)])
      await client.query('DELETE FROM clients WHERE id = $1', [drop.id])
      await client.query(
        `UPDATE clients cl SET total_revenue = sub.v, case_count = sub.n, updated_at = NOW()
         FROM (SELECT COALESCE(SUM(value),0) v, COUNT(*) n FROM cases WHERE client_name = $1) sub WHERE cl.id = $2`, [keep.doctor_name, keep.id])
    }
    await client.query('COMMIT')
    console.log('Applied.')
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
})().catch((e) => { console.error(e.message); process.exit(1) })
