const test = require('node:test');
const assert = require('node:assert/strict');
const { buildBookedWipSummary, summaryFigures, sendBookedWipSummary } = require('../../src/services/evidentReport/bookedWipSummary');

const agg = {
  runDate: '2026-11-30',
  missing: [],
  eviSmart: { ytdTotalSalesValue: 1300000 },
  wip: { cases: 613, value: 69269.37 },
  labTotals: {
    newJobs: { day: { value: 4210.5, count: 38, source: 'report10' }, mtd: { value: 92000, count: 850, source: 'report12' } },
    inLab: { thisMonth: 63563, nextMonth: 1361, count: 558 },
    onHold: { value: 1225, count: 20 },
  },
};

test('booked figures and both WIP totals come from the dashboard aggregate', () => {
  const f = summaryFigures(agg);
  assert.deepEqual(f.bookedDay, { value: 4210.5, count: 38, source: 'report10' });
  assert.deepEqual(f.bookedMtd, { value: 92000, count: 850, source: 'report12' });
  assert.equal(f.ytd, 1300000 + 1243759);
  assert.deepEqual(f.kpiWip, { value: 63563 + 1361 + 1225, count: 578 });
  assert.deepEqual(f.inProgress, { value: 69269.37, count: 613 });
});

test('a missing figure reads N/A, never $0', () => {
  const { html, figures } = buildBookedWipSummary({ runDate: '2026-11-30', missing: ['Cases Currently In Progress'], wip: { cases: 0, value: 0 }, labTotals: null, eviSmart: null });
  assert.equal(figures.bookedDay, null);
  assert.equal(figures.kpiWip, null);
  assert.equal(figures.inProgress, null);
  assert.equal(figures.ytd, null);
  assert.ok(!html.includes('>$0<'));
  assert.equal((html.match(/>N\/A</g) || []).length, 9);
});

test('the table shows every figure and where it comes from, with no em dashes', () => {
  const { subject, html } = buildBookedWipSummary(agg);
  assert.equal(subject, 'Booked Cases & WIP - Monday, November 30, 2026');
  for (const s of ['>38<', '>$4,211<', '>850<', '>$92,000<', '>$2,543,759<', '>578<', '>$66,149<', '>613<', '>$69,269<', 'Report 10', 'Report 12', 'YTD Billed Cases', 'This Month', 'Where it comes from']) {
    assert.ok(html.includes(s), `missing ${s}`);
  }
  assert.ok(!/—/.test(html));
});

test('nothing is sent when no recipient is set', async () => {
  const before = process.env.BOOKED_WIP_SUMMARY_TO;
  delete process.env.BOOKED_WIP_SUMMARY_TO;
  const r = await sendBookedWipSummary(agg);
  assert.deepEqual(r, { sent: false, reason: 'no recipients' });
  if (before !== undefined) process.env.BOOKED_WIP_SUMMARY_TO = before;
});
