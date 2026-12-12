// Downloadable reports for the sales rep app (CSV here; the app makes PDFs
// from the same JSON).

function csvField(v) {
  if (v === null || v === undefined) return ''
  const s = String(v)
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function toCsv(columns, rows) {
  const lines = [columns.map((c) => csvField(c.label)).join(',')]
  for (const r of rows) lines.push(columns.map((c) => csvField(r[c.key])).join(','))
  return lines.join('\r\n') + '\r\n'
}

const REPORT_COLUMNS = {
  leads: [
    { key: 'doctor_name', label: 'Doctor' },
    { key: 'clinic_name', label: 'Practice' },
    { key: 'brand', label: 'Brand' },
    { key: 'display_status', label: 'Status' },
    { key: 'evident_customer_code', label: 'Account number' },
    { key: 'phone', label: 'Phone' },
    { key: 'email', label: 'Email' },
    { key: 'address', label: 'Address' },
    { key: 'last_contacted_on', label: 'Last contacted' },
    { key: 'added_on', label: 'Added' },
  ],
  cases: [
    { key: 'doctor_name', label: 'Doctor' },
    { key: 'evident_case_number', label: 'Case number' },
    { key: 'patient', label: 'Patient' },
    { key: 'product', label: 'Product' },
    { key: 'booked_on', label: 'Booked' },
    { key: 'ship_date', label: 'Ship date' },
    { key: 'step', label: 'Step' },
    { key: 'on_hold', label: 'On hold' },
    { key: 'value', label: 'Value' },
    { key: 'billed_value', label: 'Billed' },
  ],
  sales: [
    { key: 'doctor_name', label: 'Doctor' },
    { key: 'booked', label: 'Booked' },
    { key: 'billed', label: 'Billed' },
  ],
}

module.exports = { toCsv, REPORT_COLUMNS }
