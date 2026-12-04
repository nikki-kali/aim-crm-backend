const test = require('node:test');
const assert = require('node:assert/strict');
const { buildBookedWipSummary, summaryFigures, sendBookedWipSummary, ytdBookedFor, inProgressFor } = require('../../src/services/evidentReport/bookedWipSummary');

// Evident's tables use <td> for the header row too.
const table = (headers, rows) => `<table><tr>${headers.map((h) => `<td>${h}</td>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`;

// Shapes as Evident sends them (checked against the real emails, 2026-12-01).
const ytdHtml = (cases, value) => table(
  ['Ref', 'Case Number', 'Customer Name', 'Product Name', 'Cases (Total)', 'Sales Value (Total)', 'N/A', 'Delaney, James', 'Alexander, WIlliam'],
  [['2158', 'JOHNSON, L', 'BFCC', 'Tray', '1', '0', '0', '', ''], ['', '', '', '', String(cases), String(value), '765790.54', '6068.43', '23132.48']],
);
const wipHtml = table(
  ['Ref', 'Company', 'Cases (in Lab)', 'Sales Value (Total WIP)', 'N/A', 'Delaney, James', 'Alexander, WIlliam'],
  [['', '', '352', '35965.34', '33051.5', '135', '2778.84'], ['KINGS', 'KINGS', '261', '33611', '33611', '', ''], ['', '', '613', '69576.34', '66662.5', '135', '2778.84']],
);
const thisMonthHtml = (stamp, header) => `Dental lab<br> ${stamp}<br> This Month - ${header}<br>Receipts: 0 (0) = 156,698<br>Invoices: 0 (0) = 156,564<br>On Hold: 1,389 (27)<br>In Lab: 17,734+50,368 (613)<br>`;

const messages = [
  { subject: 'YTD Booked Cases - Nadine', date: '2026-11-26', internalDate: 1, html: ytdHtml(7790, 794991.45) },
  { subject: 'YTD Booked Cases - Nadine', date: '2026-11-27', internalDate: 2, html: ytdHtml(7794, 794991.45) },
  { subject: 'Cases Currently In Progress', date: '2026-11-29', internalDate: 3, html: wipHtml },
  { subject: 'This Month', date: '2026-11-30', internalDate: 4, html: thisMonthHtml('30 Nov 2026 04:01', '30 Nov 2026') },
];

const agg = {
  runDate: '2026-11-27',
  missing: ['Cases Currently In Progress'],
  eviSmart: { ytdTotalSalesValue: 725722.08, dailyBilledValue: 4022.76, mtdBilledValue: 156564 },
  labTotals: {
    newJobs: { day: { value: 0, count: 0, source: 'thisMonth' }, mtd: { value: 171390.51, count: 1750, source: 'report12' } },
    inLab: { thisMonth: 17734, nextMonth: 50368, count: 613 },
    onHold: { value: 1389, count: 27 },
  },
};

test('year to date is booked, from "YTD Booked Cases - Nadine", never billed plus the previous system', () => {
  const f = summaryFigures(agg, messages);
  assert.deepEqual(f.ytd, { date: '2026-11-27', value: 794991.45, count: 7794 });
  const { html } = buildBookedWipSummary(agg, messages);
  assert.ok(html.includes('>7,794<') && html.includes('>$794,991<'));
  assert.ok(!html.includes('1,243,759') && !html.includes('725,722'));
});

test('the newest Cases Currently In Progress is used when the day has none, labelled with its own date', () => {
  const ip = inProgressFor(messages, '2026-11-27');
  assert.equal(ip.date, '2026-11-29');
  assert.deepEqual([ip.count, ip.value], [613, 69576.34]);
  assert.deepEqual(ip.kh, { count: 261, value: 33611 });
  assert.equal(ip.aim.count, 352);
  assert.equal(Math.round(ip.aim.value * 100), 3596534);
  assert.equal(inProgressFor(messages, '2026-12-10'), null);
});

test('every row says which day it covers', () => {
  const { subject, html } = buildBookedWipSummary(agg, messages);
  assert.equal(subject, 'Booked Cases & WIP - Friday, November 27, 2026');
  for (const s of [
    'Daily Total Booked Cases: Fri, Nov 27<',
    'Daily Billed: Fri, Nov 27<', '>$4,023<',
    'MTD Booked Cases (through Fri, Nov 27)',
    'year to date (through Fri, Nov 27)',
    'MTD Sales (Work in Progress) (Mon, Nov 30, morning)',
    'MTD Billed (through Fri, Nov 27)<', '>$156,564<',
    'Total WIP: Cases Currently In Progress (Sun, Nov 29)',
    '>1,750<', '>$171,391<', '>640<', '>$69,491<', '>613<', '>$69,576<',
    'AIM 352 cases / $35,965, Kings Highway 261 cases / $33,611',
    'In Lab $68,102 (613 cases) + On Hold $1,389 (27 cases)',
  ]) assert.ok(html.includes(s), `missing ${s}`);
  assert.ok(!/—/.test(html));
});

test('rows come in the order the user listed (2026-12-04)', () => {
  const { html } = buildBookedWipSummary(agg, messages);
  const at = (t) => html.indexOf(t);
  const order = ['Daily Total Booked Cases', 'Daily Billed', 'MTD Booked Cases', 'MTD Sales (Work in Progress)', 'MTD Billed', 'year to date', 'Cases Currently In Progress ('];
  order.forEach((t) => assert.ok(at(t) > 0, `missing ${t}`));
  for (let i = 1; i < order.length; i++) assert.ok(at(order[i - 1]) < at(order[i]), `${order[i - 1]} before ${order[i]}`);
});

test('a missing figure reads N/A, never $0', () => {
  const { html, figures } = buildBookedWipSummary({ runDate: '2026-11-27', missing: [], labTotals: null }, []);
  assert.equal(figures.bookedDay, null);
  assert.equal(figures.ytd, null);
  assert.equal(figures.kpiWip, null);
  assert.equal(figures.inProgress, null);
  assert.equal((html.match(/>N\/A</g) || []).length, 12);
  assert.equal(ytdBookedFor(messages, '2026-11-25'), null);
});

test('nothing is sent when no recipient is set', async () => {
  const before = process.env.BOOKED_WIP_SUMMARY_TO;
  delete process.env.BOOKED_WIP_SUMMARY_TO;
  assert.deepEqual(await sendBookedWipSummary(agg, { messages }), { sent: false, reason: 'no recipients' });
  if (before !== undefined) process.env.BOOKED_WIP_SUMMARY_TO = before;
});
