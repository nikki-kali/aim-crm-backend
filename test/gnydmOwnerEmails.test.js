const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

// The Google Sheet's script is kept in docs/; its plain logic runs here.
const ctx = vm.createContext({})
vm.runInContext(fs.readFileSync(path.join(__dirname, '../docs/gnydm-owner-emails-apps-script.gs'), 'utf8'), ctx)
const usher = { key: 'Usher' }
const c = (name, over = {}) => ({ name, owner: 'Usher', practice: '', phone: '', email: '', priority: 'Medium', contacted: 'No', next: '', ...over })

test('a called contact stays in the email until it is closed or handed over for an email', () => {
  const mail = ctx.ownerBuildEmail_(usher, [
    c('Not Called'),
    c('Left Message', { contacted: 'Yes', lastCall: 'Left voicemail, Dec 15', due: 'Fri, Dec 18' }),
    c('Closed One', { contacted: 'Yes', next: 'No follow-up needed' }),
    c('Emailed One', { next: 'Send email for them' }),
    c('Someone Else', { owner: 'Yoel' }),
  ], 'Thu, Dec 17')
  assert.equal(mail.open, 2)
  assert.equal(mail.subject, 'Your GNYDM show contacts: 2 contacts to follow up (Thu, Dec 17)')
  assert.match(mail.html, /Still need a first call \(1\)[\s\S]*Not Called[\s\S]*Already called, follow-up still open \(1\)[\s\S]*Left Message[\s\S]*Left voicemail, Dec 15[\s\S]*Next follow-up: Fri, Dec 18/)
  assert.match(mail.html, /We are following up by email:<\/b> Emailed One/)
  assert.doesNotMatch(mail.html, /Closed One|Someone Else/)
})

test('no email when nobody is left', () => {
  assert.equal(ctx.ownerBuildEmail_(usher, [c('A', { next: 'No follow-up needed' })], 'x'), null)
})

test('Frederick is on the running list but gets no daily email', () => {
  assert.deepEqual([...ctx.OWNERS].filter((o) => o.daily !== false).map((o) => o.key), ['Usher', 'Yoel', 'Stephen'])
  assert.ok([...ctx.OWNERS].some((o) => o.key === 'Frederick'))
})
