require('dotenv').config()
const test = require('node:test')
const assert = require('node:assert/strict')
const db = require('../src/config/db')
// Sales figures come from Evident's MTD billed email; tests have no Gmail
// access, so stub that one lookup BEFORE whatsappDailyPost reads it.
const salesRepDailyReport = require('../src/services/salesRepDailyReport')
let mtdStub = async () => 1000
salesRepDailyReport.evidentMtdForRep = (...args) => mtdStub(...args)
// New doctors come from Evident's "New Doctors" emails; no Gmail in tests either.
let namesStub = async () => null
salesRepDailyReport.eviSmartNewDoctorsForRep = async (...args) => {
  const names = await namesStub(...args)
  return names && names.map((name) => ({ name, firstCaseIso: '2026-10-01' }))
}
let fredStub = async () => null
salesRepDailyReport.frederickNewDoctors = (...args) => fredStub(...args)
let yoelStub = async () => null
salesRepDailyReport.doctorsOnlyNewDoctors = (dateStr, key) => (key === 'yoelNewDoctors' ? yoelStub(dateStr) : fredStub(dateStr))
// Frederick's and Yoel's sales: the same Evident emails, and their CRM goal.
let repMtdStub = async () => 0
salesRepDailyReport.doctorsOnlyRepMtd = (...args) => repMtdStub(...args)
let targetStub = async () => null
salesRepDailyReport.setMonthlySalesTarget = (...args) => targetStub(...args)
const { repMtdOrZero } = salesRepDailyReport
const { buildWhatsappDailyPost, buildWhatsappImageHtml, pickDailyMessage, buildCaption, isOnPace, newDoctorsSinceLastPost, doctorsOnlyRep } = require('../src/services/whatsappDailyPost')

test('the image and caption have no "acquired this week" section either', async () => {
  const post = await buildWhatsappDailyPost('2026-10-02', 2)
  assert.ok(post.reps.every((r) => r.doctorsThisWeek === undefined))
  assert.doesNotMatch(post.caption, /This week:/)
  const html = buildWhatsappImageHtml(post, 'msg')
  assert.doesNotMatch(html, /Acquired this week/i)
})

test('the image has no last-month section, and no last-month figures are fetched', async () => {
  const calls = []
  mtdStub = async (email, dateStr, kind) => { calls.push(dateStr); return 100 }
  try {
    const post = await buildWhatsappDailyPost('2026-10-02', 2)
    assert.ok(post.reps.every((r) => r.lastMonth === undefined))
    assert.deepEqual([...new Set(calls)], ['2026-10-02'], 'only this month\'s figure is requested')
    const html = buildWhatsappImageHtml(post, 'msg')
    assert.doesNotMatch(html, /Last month/i)
    assert.match(html, /This month/)
  } finally {
    mtdStub = async () => 1000
  }
})

test('pickDailyMessage returns a start-of-month themed message for the first 5 days of the month', () => {
  const msg = pickDailyMessage(2)
  assert.equal(typeof msg, 'string')
  assert.ok(msg.length > 0)
})

test('pickDailyMessage returns the normal rotating quote after the first 5 days of the month', () => {
  const { PUSH_QUOTES } = require('../src/services/email')
  const msg = pickDailyMessage(20)
  assert.ok(PUSH_QUOTES.includes(msg))
})

test('monthly sales come from Evident MTD billed (sales = billed), not the CRM case sum', async () => {
  mtdStub = async (email, dateStr, kind) => (kind === 'billed' && email === 'williama@aimdentallab.com' && dateStr === '2026-10-01' ? 569.96 : 0)
  try {
    const post = await buildWhatsappDailyPost('2026-10-01', 2)
    const william = post.reps.find((r) => r.firstName === 'William')
    assert.equal(william.salesCur, 569.96)
    assert.doesNotMatch(post.caption, /\$/, 'the caption carries no figures')
  } finally {
    mtdStub = async () => 1000
  }
})

test('when the Evident MTD billed email is unavailable, sales show "—" instead of a made-up number', async () => {
  mtdStub = async () => null
  try {
    const post = await buildWhatsappDailyPost('2026-10-01', 2)
    assert.ok(post.reps.every((r) => r.salesCur === null))
    assert.equal(post.team.salesCur, null)
    const html = buildWhatsappImageHtml(post, 'msg')
    assert.match(html, />—</)
    assert.doesNotMatch(html, /NaN/)
  } finally {
    mtdStub = async () => 1000
  }
})

test('each rep shows month-to-date BOOKED and BILLED (both from Evident) on the image, not in the caption', async () => {
  mtdStub = async (email, dateStr, kind) => {
    const william = email === 'williama@aimdentallab.com'
    if (kind === 'billed') return william ? 569.96 : 0
    return william ? 532.49 : 261
  }
  try {
    const post = await buildWhatsappDailyPost('2026-10-05', 6)
    const william = post.reps.find((r) => r.firstName === 'William')
    assert.equal(william.salesCur, 569.96, 'billed still drives the Monthly sales bar')
    assert.equal(william.bookedCur, 532.49)
    // James Delaney was removed from the post (user request, 2026-12-04).
    assert.equal(post.reps.find((r) => r.firstName === 'James'), undefined)
    assert.equal(post.team.bookedCur, 532.49)
    assert.doesNotMatch(post.caption, /\$|Booked|Billed/)
    const text = buildWhatsappImageHtml(post, 'msg').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ')
    assert.match(text, /William Alexander|William/)
    assert.match(text, /Booked \$532 Billed \$570/)
    assert.doesNotMatch(text, /James|\$261/)
  } finally {
    mtdStub = async () => 1000
  }
})

test('a booked figure Evident did not provide shows a dash, not a made-up number, and does not break the billed figure', async () => {
  mtdStub = async (email, dateStr, kind) => (kind === 'booked' ? null : 100)
  try {
    const post = await buildWhatsappDailyPost('2026-10-05', 6)
    assert.ok(post.reps.every((r) => r.bookedCur === null && r.salesCur === 100))
    assert.equal(post.team.bookedCur, null)
    const html = buildWhatsappImageHtml(post, 'msg')
    assert.doesNotMatch(html, /NaN|undefined/)
  } finally {
    mtdStub = async () => 1000
  }
})

test('the new doctor or practice names appear under each rep on the image', async () => {
  namesStub = async (email) => (email === 'williama@aimdentallab.com' ? ['Dr. Idelle Brand', 'Domino Dental'] : [])
  try {
    const post = await buildWhatsappDailyPost('2026-10-08', 9)
    const william = post.reps.find((r) => r.firstName === 'William')
    assert.deepEqual(william.newDoctorNames, ['Dr. Idelle Brand', 'Domino Dental'])
    assert.equal(post.reps.length, 1, 'William only: James was removed 2026-12-04')
    const text = buildWhatsappImageHtml(post, 'msg').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ')
    assert.match(text, /Dr\. Idelle Brand/)
    assert.match(text, /Domino Dental/)
  } finally {
    namesStub = async () => null
  }
})

test('names are escaped on the image, and an unavailable names lookup shows nothing and breaks nothing', async () => {
  namesStub = async () => ['<b>Evil</b> & Co']
  try {
    const post = await buildWhatsappDailyPost('2026-10-08', 9)
    const html = buildWhatsappImageHtml(post, 'msg')
    assert.doesNotMatch(html, /<b>Evil<\/b>/)
    assert.match(html, /&lt;b&gt;Evil&lt;\/b&gt; &amp; Co/)
  } finally {
    namesStub = async () => null
  }
  const post2 = await buildWhatsappDailyPost('2026-10-08', 9)
  assert.ok(post2.reps.every((r) => Array.isArray(r.newDoctorNames) && r.newDoctorNames.length === 0))
  assert.doesNotMatch(buildWhatsappImageHtml(post2, 'msg'), /undefined|NaN/)
})

// The caption: no figures, just the greeting, congratulations, good work and
// one neutral nudge (user request, 2026-11-03). Pure, so no DB or Gmail.
const rep = (over) => ({ firstName: 'Rep', salesCur: 0, salesTarget: 20000, signedSinceLastPost: [], ...over })

test('caption: greets the team and carries no numbers', () => {
  const c = buildCaption({ reps: [rep({ firstName: 'James', salesCur: 1234.56 })], dateStr: '2026-11-16', monthName: 'November' })
  assert.match(c, /^\*Good morning, team!\*/)
  assert.doesNotMatch(c, /\d/)
})

test('caption: congratulates a rep by name for each doctor signed since the last post', () => {
  const c = buildCaption({ reps: [rep({ firstName: 'William', signedSinceLastPost: ['A.R Assadian', 'Leslie Lopez'] }), rep({ firstName: 'James' })], dateStr: '2026-11-16', monthName: 'November' })
  assert.match(c, /Congratulations, William, on bringing in A\.R Assadian and Leslie Lopez!/)
  assert.doesNotMatch(c, /Congratulations, James/)
})

test('caption: "great work" only for a rep on pace for the monthly sales goal', () => {
  // 16 Nov 2026 is the 11th of 21 weekdays: even pace is 52%, on track from 47%.
  const c = buildCaption({ reps: [rep({ firstName: 'William', salesCur: 10000 }), rep({ firstName: 'James', salesCur: 2000 })], dateStr: '2026-11-16', monthName: 'November' })
  assert.match(c, /Great work, William: you're on track for your November sales goal/)
  assert.doesNotMatch(c, /Great work, James/)
})

test('caption: one neutral team-wide line when anyone is behind, naming no one', () => {
  const c = buildCaption({ reps: [rep({ firstName: 'William', salesCur: 10000 }), rep({ firstName: 'James', salesCur: 0 })], dateStr: '2026-11-16', monthName: 'November' })
  const neutral = c.split('\n').filter((l) => /slower than we'd like/.test(l))
  assert.equal(neutral.length, 1)
  assert.doesNotMatch(neutral[0], /James|William/)
})

test('caption: everyone on pace gets a momentum line instead of the neutral one', () => {
  const c = buildCaption({ reps: [rep({ firstName: 'William', salesCur: 15000 })], dateStr: '2026-11-16', monthName: 'November' })
  assert.doesNotMatch(c, /slower/)
  assert.match(c, /keep the momentum going/)
})

test('pace: an unavailable figure is never "on track"', () => {
  assert.equal(isOnPace(rep({ salesCur: null }), '2026-11-16'), false)
  assert.equal(isOnPace(rep({ salesCur: 1e9, salesTarget: 0 }), '2026-11-16'), false)
})

test('new since last post: the report day, plus a weekend before a Monday, but not the Friday before', () => {
  const list = [
    { name: 'Fri', firstCaseIso: '2026-10-30' },
    { name: 'Sat', firstCaseIso: '2026-10-31' },
    { name: 'Mon', firstCaseIso: '2026-11-02' },
  ]
  assert.deepEqual(newDoctorsSinceLastPost(list, '2026-11-02').map((d) => d.name), ['Sat', 'Mon'])
  assert.deepEqual(newDoctorsSinceLastPost(list, '2026-10-30').map((d) => d.name), ['Fri'])
  assert.deepEqual(newDoctorsSinceLastPost(null, '2026-11-02'), [])
})

// Frederick Zareh: new doctors only, 2 a week and 8 a month (2026-12-03).
const doc = (name, firstCaseIso) => ({ name, firstCaseIso })

test('Frederick: month and week counts, the week starting Monday and reaching into last month', () => {
  // Thu 3 Dec 2026: the week began Mon 30 Nov.
  const f = doctorsOnlyRep({ current: [doc('Dr. A', '2026-12-01'), doc('Dr. B', '2026-12-03')], previous: [doc('Dr. C', '2026-11-30'), doc('Dr. D', '2026-11-27')] }, '2026-12-03')
  assert.equal(f.firstName, 'Frederick')
  assert.deepEqual([f.monthCur, f.monthTarget, f.weekCur, f.weekTarget], [2, 8, 3, 2])
  assert.deepEqual(f.newDoctorNames, ['Dr. A', 'Dr. B'])
  assert.deepEqual(f.signedSinceLastPost, ['Dr. B'])
})

test('Frederick: unknown counts stay unknown (a dash), never 0', () => {
  const none = doctorsOnlyRep(null, '2026-12-03')
  assert.equal(none.monthCur, null)
  assert.equal(none.weekCur, null)
  // A week that began last month cannot be counted without last month's list.
  const noPrev = doctorsOnlyRep({ current: [], previous: null }, '2026-12-03')
  assert.deepEqual([noPrev.monthCur, noPrev.weekCur], [0, null])
  const html = buildWhatsappImageHtml({ dateStr: '2026-12-03', reps: [], doctorReps: [none] }, 'msg')
  const text = html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ')
  assert.match(text, /Frederick/)
  assert.match(text, /Monthly sales — no goal set/)
  assert.match(text, /Booked — Billed —/)
  assert.match(text, /New doctors — — of 8/)
  assert.doesNotMatch(html, /NaN|undefined|null/)
})

test('Frederick: his card shows on the image next to William\'s, and he is not in the sales team totals', async () => {
  fredStub = async () => ({ current: [doc('Smile Dental', '2026-12-02')], previous: [], source: 'report' })
  targetStub = async (email) => (email === 'frederick@aimdentallab.com' ? 15000 : null)
  try {
    const post = await buildWhatsappDailyPost('2026-12-03', 3)
    assert.deepEqual(post.doctorReps.map((r) => r.firstName), ['Frederick', 'Yoel'])
    assert.ok(post.reps.every((r) => r.firstName !== 'Frederick'))
    const text = buildWhatsappImageHtml(post, 'msg').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ')
    assert.match(text, /Frederick This month Monthly sales 0% \$0 of \$15,000 Booked \$0 Billed \$0 New doctors 13% 1 of 8 Smile Dental/)
    assert.equal(post.team.salesTarget, post.reps.reduce((n, r) => n + r.salesTarget, 0), 'his goal is not in the team total')
    assert.ok(text.indexOf('William') < text.indexOf('Frederick'))
  } finally {
    targetStub = async () => null
    fredStub = async () => null
  }
})

test('caption: congratulates Frederick, praises a met weekly goal, and he never triggers the sales nudge', () => {
  const fred = { firstName: 'Frederick', weekTarget: 2, monthTarget: 8, weekCur: 2, monthCur: 2, signedSinceLastPost: ['Smile Dental'] }
  const c = buildCaption({ reps: [rep({ firstName: 'William', salesCur: 15000 })], doctorReps: [fred], dateStr: '2026-11-16', monthName: 'November' })
  assert.match(c, /Congratulations, Frederick, on bringing in Smile Dental!/)
  assert.match(c, /Great work, Frederick: you've reached this week's new doctor goal/)
  assert.doesNotMatch(c, /slower/)
  assert.doesNotMatch(c, /\d/)
  const c2 = buildCaption({ reps: [], doctorReps: [{ ...fred, weekCur: 1, signedSinceLastPost: [] }], dateStr: '2026-11-16', monthName: 'November' })
  assert.doesNotMatch(c2, /Frederick/)
})

test('Yoel: his card follows Frederick\'s, with the same goals and his own new doctors (user, 2026-12-15)', async () => {
  yoelStub = async () => ({ current: [doc('Dr. Ira Biderman', '2026-12-01'), doc('Dr. Shahabuddin', '2026-12-07')], previous: [], source: 'crm' })
  repMtdStub = async (key, dateStr, kind) => (key === 'yoel' ? (kind === 'billed' ? 8683.99 : 6115.98) : 0)
  try {
    const post = await buildWhatsappDailyPost('2026-12-07', 8)
    assert.ok(post.reps.every((r) => r.firstName !== 'Yoel'))
    const text = buildWhatsappImageHtml(post, 'msg').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ')
    // No sales goal is set for him in the CRM: the card says so, no made-up goal.
    assert.match(text, /Yoel This month Monthly sales \$8,684 no goal set Booked \$6,116 Billed \$8,684 New doctors 25% 2 of 8 Dr\. Ira Biderman Dr\. Shahabuddin/)
    assert.ok(text.indexOf('Frederick') < text.indexOf('Yoel'))
    assert.match(post.caption, /Congratulations, Yoel, on bringing in Dr\. Shahabuddin!/)
  } finally {
    yoelStub = async () => null
    repMtdStub = async () => 0
  }
})

test('every card is full width, one under another (user, 2026-12-15)', () => {
  const doctor = (firstName) => ({ firstName, monthCur: 1, monthTarget: 8, weekCur: 1, weekTarget: 2, newDoctorNames: [] })
  const html = buildWhatsappImageHtml({
    dateStr: '2026-12-14',
    reps: [{ firstName: 'William', salesCur: 1, bookedCur: 1, salesTarget: 10, docsCur: 1, docsTarget: 8, newDoctorNames: [] }],
    doctorReps: [doctor('Frederick'), doctor('Yoel')],
  }, 'msg')
  const cards = html.match(/<div style="margin-top:1[48]px">\s*<div style="[^"]*border-radius:26px[^"]*">/g) || []
  assert.equal(cards.length, 3, 'each card sits in its own row')
  assert.ok(cards.every((c) => !/flex/.test(c)))
})

test('a rep with no column in Evident has $0 only when the columns add up to the company total', () => {
  const byRep = { na: 60, james: 0, william: 40, yoel: 100 }
  assert.equal(repMtdOrZero(byRep, 'yoel', 200), 100)
  assert.equal(repMtdOrZero(byRep, 'fred', 200), 0)
  // $50 sits under a name the parser doesn't know: it may be his, so it is unknown.
  assert.equal(repMtdOrZero(byRep, 'fred', 250), null)
  assert.equal(repMtdOrZero(null, 'fred', 200), null)
})
