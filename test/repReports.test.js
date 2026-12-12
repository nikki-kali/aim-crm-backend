const test = require('node:test')
const assert = require('node:assert/strict')
const { toCsv } = require('../src/services/repReports')

test('toCsv quotes commas, quotes and new lines; null is empty; CRLF lines', () => {
  assert.equal(
    toCsv([{ key: 'a', label: 'Doctor' }], [{ a: 'Smith, John' }, { a: 'Say "hi"' }, { a: null }]),
    'Doctor\r\n"Smith, John"\r\n"Say ""hi"""\r\n\r\n',
  )
  assert.equal(toCsv([{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], [{ a: 'two\nlines', b: 3 }]), 'A,B\r\n"two\nlines",3\r\n')
})
