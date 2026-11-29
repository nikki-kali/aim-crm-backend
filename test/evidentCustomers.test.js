const test = require('node:test')
const assert = require('node:assert/strict')
const { parseCustomerExport, emailsIn } = require('../src/services/evidentCustomers')

const HEAD = '<TABLE cellspacing=1 class=List><TR>\n<TH>Code<TH>Status<TH>Title<TH>Forename<TH>Surname<TH>Business<TH>Street<TH>Area<TH>City<TH>State<TH>Zip<TH>Phone<TH>Mobile<TH>Fax<TH>Email\n'
const row = (cells) => `<TR class=R0><TD align=center>${cells.join('<TD>')}\n`
const file = (rows) => `<DIV class=title>Customer Export</DIV>${HEAD}${rows.join('')}</TABLE>`

test('parses customers, skips the test account, keeps every email', () => {
  const html = file([
    row(['A10101', 'Active', '', 'AIM TEST', '', 'THIS IS A TEST ACCOUNT', '', '', '', '', '', '', '', '', '']),
    row(['A1101', 'Active', '', '23RD STREET DENTAL', '', '23RD STREET DENTAL', '"49 West 23rd Street, 12th Fl"', '', 'New York', 'NY', '10010', '212-206-7215', '', '212-206-9108', '']),
    row(['A1114', 'Active', 'DR.', 'Calvin', 'Harrison', 'BEST CARE DENTAL', '2832 East Atlanta Rd', 'Suite B2', 'Ellenwood', 'GA', '30294', '770-474-3535', '', '', 'Front@Best.com; billing@best.com']),
  ])
  const out = parseCustomerExport(html)
  assert.equal(out.length, 2)
  assert.deepEqual(out[0], {
    code: 'A1101', status: 'Active', name: '23RD STREET DENTAL', business: '23RD STREET DENTAL',
    street: '49 West 23rd Street, 12th Fl', area: null, city: 'New York', state: 'NY', zip: '10010',
    phone: '212-206-7215', mobile: null, fax: '212-206-9108', emails: [],
  })
  assert.equal(out[1].name, 'DR. Calvin Harrison')
  assert.deepEqual(out[1].emails, ['front@best.com', 'billing@best.com'])
})

test('refuses a file whose columns changed', () => {
  assert.throws(() => parseCustomerExport('<TABLE><TR><TH>Code<TH>Email\n<TR><TD>A1<TD>x@y.com</TABLE>'), /Unexpected Customer Export columns/)
  assert.throws(() => parseCustomerExport('<html>nothing</html>'), /Unexpected/)
})

test('refuses a code listed twice', () => {
  const r = row(['A1', 'Active', '', 'X', '', 'X', '', '', '', '', '', '', '', '', ''])
  assert.throws(() => parseCustomerExport(file([r, r])), /appears twice/)
})

test('email cells: separators, duplicates, junk', () => {
  assert.deepEqual(emailsIn('a@x.com,b@y.org  A@X.com'), ['a@x.com', 'b@y.org'])
  assert.deepEqual(emailsIn('none on file'), [])
  assert.deepEqual(emailsIn(''), [])
})
