const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseAndAggregate, extractDailyBookedCustomerNames, extractCaseTotals, extractBookingRows, extractBilledRows, extractEviSmartTotals, eviSmartSubjectDate, pickEviSmartForDate, repKeyFromSalesperson, applyEmailMtdTotals } = require('../../src/services/evidentReport/parseEvident');
const { buildReport1Email, buildReport2Email, buildReport3Email, buildCombinedLeadershipEmail } = require('../../src/services/evidentReport/buildReport');

function fixture(name) {
  return fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf-8');
}

// These fixtures are real emails pulled from media@aimdentallab.com
// (Sept 10-12 2026, plus 3 company-wide report types added 2026-09-16,
// plus a 4th — MTD Booked Daily Update — that started arriving
// 2026-09-16 too), not synthetic data - the numbers asserted below are
// the actual totals Evident sent (the MTD Booked Daily Update fixture is
// a trimmed-down real-shaped sample, not the full real row list, but its
// header/totals-row structure matches the real email exactly).
const ALL_MESSAGES = [
  { subject: "Daily Booked Cases - James' Doctors", html: fixture('daily-booked-james.html') },
  { subject: "Daily Booked Cases - William's Doctors", html: fixture('daily-booked-william-nodata.html') },
  { subject: "MTD Booked Cases - James' Doctors", html: fixture('mtd-booked-james.html') },
  { subject: "MTD Booked Cases - William's Doctors", html: fixture('mtd-booked-william.html') },
  { subject: 'Cases Currently In Progress', html: fixture('wip-cases-in-progress.html') },
  { subject: "YTD Booked Cases - James' Doctors", html: fixture('ytd-booked-james.html') },
  { subject: "YTD Booked Cases - William's Doctors", html: fixture('ytd-booked-william.html') },
  { subject: 'Daily Booking Report - Nadine', html: fixture('company-daily-booked-nadine.html') },
  { subject: 'Daily Billed Report - Nadine', html: fixture('company-daily-billed-nadine.html') },
  { subject: 'Daily MTD Total Billed', html: fixture('company-mtd-total-billed.html') },
  { subject: 'MTD Booked Daily Update', html: fixture('company-mtd-booked-daily-update.html') },
];

test('parses and combines all 11 report types correctly', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-11' });

  assert.equal(agg.missing.length, 0);

  // Daily: only James had a booking (1 case, $117 WIP, $0 billed); William had none.
  assert.equal(agg.booked.daily.count, 1);
  assert.equal(agg.booked.daily.billed, 0);
  assert.equal(agg.booked.daily.value, 117);

  // MTD: James 8 cases/$501 billed/$1061.91 WIP, William 4 cases/$77.49 billed/$262.47 WIP.
  assert.equal(agg.booked.mtd.count, 12);
  assert.equal(agg.booked.mtd.billed, 578.49);
  assert.equal(agg.booked.mtd.wip, 1324.38);
  assert.equal(Math.round(agg.booked.mtd.value * 100) / 100, 1902.87);

  // YTD: James 36 cases/$3866.85 billed/$515.94 WIP, William 38 cases/$4152.28 billed/$262.47 WIP.
  assert.equal(agg.booked.ytd.count, 74);
  assert.equal(Math.round(agg.booked.ytd.billed * 100) / 100, 8019.13);
  assert.equal(Math.round(agg.booked.ytd.wip * 100) / 100, 778.41);
  assert.equal(Math.round(agg.booked.ytd.value * 100) / 100, 8797.54);
  assert.equal(agg.booked.ytd.byRep.james.count, 36);
  assert.equal(agg.booked.ytd.byRep.william.count, 38);

  // WIP: 382 cases / $46,709.54 total, split AIM 166/$16,756.54 and KH 216/$29,953.
  assert.equal(agg.wip.cases, 382);
  assert.equal(agg.wip.value, 46709.54);
  assert.equal(agg.wip.kh.cases, 216);
  assert.equal(agg.wip.kh.value, 29953);
  assert.equal(agg.wip.aim.cases, 166);
  assert.equal(Math.round(agg.wip.aim.value * 100) / 100, 16756.54);
  assert.equal(agg.wip.byRep.james, 1061.91);
  assert.equal(agg.wip.byRep.william, 262.47);

  // Company-wide totals — real numbers from the 2026-09-16 Evident inbox.
  assert.equal(agg.companyDailyBooked, 8065.22);
  assert.equal(agg.companyDailyBookedCount, 94);
  assert.equal(agg.companyDailyBilled, 1622.74);
  assert.equal(agg.companyMtdBilled, 89442.46);
  assert.equal(agg.companyMtdBooked, 6935);
});

test('parseAndAggregate exposes companyDailyBookedRows for the Leadership Report customer-detail table', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-11' });
  assert.equal(agg.companyDailyBookedRows.length, 94);
  assert.deepEqual(agg.companyDailyBookedRows[0], { ref: '5569', customerName: 'SUNSET TERRACE', customerCode: 'A1267', value: 0, salesperson: '' });
  assert.deepEqual(agg.companyDailyBookedRows[93], { ref: '5663', customerName: 'Dr. ALBERTO GONZALEZ', customerCode: 'A1298', value: 0, salesperson: 'william' });
});

test("Today's Booked Cases table comes from EviSmart's own Daily Booked by Customer table (real Sept 22 email), and is omitted when there are none", () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-22' });
  agg.eviSmart = extractEviSmartTotals(fixture('evismart-daily-sales-report-sep22-populated.html'));
  const { html } = buildReport1Email(agg, []);
  // Real email: 53 customers, 116 cases, $8,414.19 (reconciles exactly
  // with the email's own Daily Booked total).
  assert.match(html, /Booked Cases · [A-Za-z]{3}, [A-Za-z]{3} \d+ \(116 cases, 53 customers\)/);
  assert.match(html, />A1116 - BROOKDALE MAIN</);
  assert.match(html, />A1116 - BROOKDALE MAIN<[\s\S]{0,300}?>12<[\s\S]{0,300}?\$966\.43/);
  assert.match(html, />A1147 - DR\. JENNIFER FLIGR</);

  // A real no-bookings day (Sept 23 fixture) has no table at all.
  const emptyAgg = { ...agg, eviSmart: extractEviSmartTotals(fixture('evismart-daily-sales-report.html')) };
  const { html: emptyHtml } = buildReport1Email(emptyAgg, []);
  assert.doesNotMatch(emptyHtml, /Booked Cases · /);

  // No EviSmart pull at all: no table, and the old Evident row list is no
  // longer used to fill it in.
  const { html: noEsHtml } = buildReport1Email({ ...agg, eviSmart: null }, []);
  assert.doesNotMatch(noEsHtml, /Booked Cases · /);
});

test("Today's Booked Cases table HTML-escapes customer names (not a trusted constant — real EviSmart data)", () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-22' });
  agg.eviSmart = {
    ...extractEviSmartTotals(fixture('evismart-daily-sales-report.html')),
    dailyCustomers: [{ name: '<script>alert(1)</script>', count: 1, value: 10 }],
  };
  const { html } = buildReport1Email(agg, []);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('extractEviSmartTotals reads the populated Daily Booked by Customer table from a real Sept 22 email', () => {
  const totals = extractEviSmartTotals(fixture('evismart-daily-sales-report-sep22-populated.html'));
  assert.equal(totals.dailyBookedCount, 116);
  assert.equal(totals.dailyBookedValue, 8414.19);
  assert.equal(totals.dailyBilledValue, 5519.16);
  assert.equal(totals.dailyCustomers.length, 53);
  assert.deepEqual(totals.dailyCustomers[0], { name: 'A1116 - BROOKDALE MAIN', count: 12, value: 966.43 });
  // The rows add up to the email's own stated daily total.
  assert.equal(totals.dailyCustomers.reduce((n, c) => n + c.count, 0), 116);
  assert.equal(Math.round(totals.dailyCustomers.reduce((n, c) => n + c.value, 0) * 100) / 100, 8414.19);
  assert.equal(totals.lastMonth.billed, 145872.42);
});

test('Report #1 renders Daily/MTD/YTD Booked+Billed straight from a real EviSmart Daily Sales Report, plus the $2.7M YTD goal bar', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-23' });
  agg.eviSmart = extractEviSmartTotals(fixture('evismart-daily-sales-report.html'));
  const { html } = buildReport1Email(agg);

  assert.match(html, /\$0\.00/); // Daily Booked value
  assert.match(html, />0 cases</); // Daily Booked count
  assert.match(html, /\$124\.00/); // Daily Billed
  assert.match(html, /\$121,610\.28/); // MTD Booked value
  assert.match(html, /1,292 cases/); // MTD Booked count
  assert.match(html, /\$124,786\.97/); // MTD Billed
  // No YTD Billed card (Ben asked for total sales value, not billed).
  assert.doesNotMatch(html, /YTD Billed/);
  assert.doesNotMatch(html, /\$337,992\.27/);
  // YTD Sales Value Total: 388621.46 (EviSmart) + 1243759 (legacy) = 1632380.46.
  assert.match(html, /\$1,632,380\.46/);
  assert.match(html, /Includes \$1,243,759 from the previous system/);
  // $2.7M goal bar, reusing the same goalBar component per-rep goals use.
  assert.match(html, /\$2\.7M YTD Sales Value Total Goal/);
  assert.match(html, /\$1,632,380\.46 \/ \$2,700,000\.00 \(60%\)/);
  assert.match(html, /\$1,067,619\.54 remaining to reach target/);
});

test('Report #1 shows "N/A" (not a fabricated $0) with a clear notice when today\'s EviSmart pull is unavailable', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-19' });
  agg.eviSmart = null; // a real "could not run (not logged in)" day
  const { html } = buildReport1Email(agg);

  assert.match(html, /today's EviSmart Daily Sales Report pull didn't come through/);
  assert.match(html, />N\/A</);
  assert.doesNotMatch(html, /\$2\.7M YTD Sales Value Total Goal/); // no fabricated goal progress either
});

test('parseAndAggregate exposes real per-rep MTD columns and Daily Billed rows for Report #2', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-11' });
  assert.deepEqual(agg.companyMtdBookedByRep, { na: 6935, james: 0, william: 0 });
  assert.deepEqual(agg.companyMtdBilledByRep, { na: 87486.04, james: 1458.97, william: 497.45 });
  assert.equal(agg.companyDailyBilledRows.length, 34);
});

test('By Sales Rep section (Report #2) renders real per-rep daily and MTD figures', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-11' });
  const { html } = buildReport2Email(agg);

  // No "By Sales Rep" sub-label, and each rep sits in their own card
  // (user request, 2026-09-23).
  assert.doesNotMatch(html, /By Sales Rep/);
  // James Delaney was removed from the dashboard (user request, 2026-12-04).
  assert.doesNotMatch(html, /James Delaney/);
  assert.match(html, /William Alexander/);
  assert.match(html, /William Alexander[\s\S]*?<div style="margin:14px 36px 0;padding:16px 18px[^"]*">\s*<p[^>]*>Frederick Zareh/);
  // Real fixture: William has exactly 1 booked case (Dr. Alberto Gonzalez,
  // $0) and 1 billed case ($0) attributed to him; James has none of either.
  // Rendered as a compact mini stat card: count, then value inline.
  assert.match(html, />1 <span[\s\S]{0,100}?\$0\.00/);
  // Real per-rep MTD columns straight from Evident's own totals row.
  assert.doesNotMatch(html, /\$1,458\.97/); // James MTD Billed, no longer shown
  assert.match(html, /\$497\.45/); // William MTD Billed
});

test('By Sales Rep MTD columns show "-" (not a fabricated $0) when the report has no per-rep breakdown', () => {
  const messagesWithoutMtdBooked = ALL_MESSAGES.filter((m) => m.subject !== 'MTD Booked Daily Update');
  const agg = parseAndAggregate(messagesWithoutMtdBooked, { runDate: '2026-09-11' });
  assert.equal(agg.companyMtdBookedByRep, null);
  const { html } = buildReport2Email(agg);
  assert.match(html, /"-" = no per-rep MTD breakdown that day/);
});

test('Goal Progress section (Report #3) renders real goal data passed in by the caller and is omitted when there are none', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-11' });
  const repGoals = [
    {
      repName: 'James Delaney',
      goals: [
        { title: '36 New Doctors by Dec 2026', metric: 'new_doctors', target: 36, current_value: 3, progress_pct: 8 },
        { title: '$30K Monthly Sales - September 2026', metric: 'monthly_revenue', target: 30000, current_value: 12450, progress_pct: 42 },
      ],
    },
    { repName: 'William Alexander', goals: [] },
  ];
  const { html } = buildReport3Email(agg, [], repGoals);

  assert.match(html, /Goal Progress/);
  assert.match(html, /James Delaney/);
  assert.match(html, /36 New Doctors by Dec 2026/);
  assert.match(html, /3 \/ 36 \(8%\)/);
  assert.match(html, /\$12,450\.00 \/ \$30,000\.00 \(42%\)/);
  // Remaining-to-target (Ben Silberstein's formal spec, 2026-09-19):
  // 36 - 3 = 33 doctors remaining; $30,000 - $12,450 = $17,550 remaining.
  assert.match(html, /33 remaining to reach target/);
  assert.match(html, /\$17,550\.00 remaining to reach target/);
  // William has zero active goals — his name should not appear in the
  // goals section since there's nothing real to show for him.
  const goalsSectionStart = html.indexOf('Goal Progress');
  const goalsSectionHtml = html.slice(goalsSectionStart, goalsSectionStart + 2000);
  assert.doesNotMatch(goalsSectionHtml, /William Alexander/);

  // Report #3 is its own email now, so an empty goals list still sends a
  // real "Goal Progress" section (with an explicit no-goals message)
  // rather than omitting the section entirely — unlike the old combined
  // layout, this report has nothing else in it to give an empty section
  // context.
  const { html: noGoalsHtml } = buildReport3Email(agg, [], []);
  assert.match(noGoalsHtml, /Goal Progress/);
  assert.match(noGoalsHtml, /No active goals for William this period\./);
});

test('Goal Progress "remaining to reach target" reads "Target reached" once a goal hits 100%', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-11' });
  const repGoals = [
    { repName: 'James Delaney', goals: [{ title: '36 New Doctors by Dec 2026', metric: 'new_doctors', target: 36, current_value: 40, progress_pct: 100 }] },
  ];
  const { html } = buildReport3Email(agg, [], repGoals);
  assert.match(html, /Target reached/);
  assert.doesNotMatch(html, /remaining to reach target/);
});

test('Goal Progress section HTML-escapes goal titles (not a trusted constant — admin-entered text)', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-11' });
  const repGoals = [
    { repName: 'James Delaney', goals: [{ title: '<script>alert(1)</script>', metric: 'new_doctors', target: 10, current_value: 1, progress_pct: 10 }] },
  ];
  const { html } = buildReport3Email(agg, [], repGoals);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('"No data was returned" reports as zero, not a crash', () => {
  const agg = parseAndAggregate(
    [{ subject: "Daily Booked Cases - William's Doctors", html: fixture('daily-booked-william-nodata.html') }],
    { runDate: '2026-09-11' }
  );
  assert.equal(agg.booked.daily.byRep.william.count, 0);
  assert.equal(agg.booked.daily.byRep.william.hasData, false);
});

test('flags missing reports instead of silently under-reporting', () => {
  const agg = parseAndAggregate(
    [{ subject: "Daily Booked Cases - James' Doctors", html: fixture('daily-booked-james.html') }],
    { runDate: '2026-09-11' }
  );
  assert.equal(agg.missing.length, 10);
  assert.ok(agg.missing.includes('Cases Currently In Progress'));
  assert.ok(agg.missing.includes('Daily Booking Report - Nadine'));
  assert.ok(agg.missing.includes('MTD Booked Daily Update'));
});

test('Report #3\'s month-by-month trend chart uses the Jul baseline, EviSmart August figures, and real EviSmart September MTD figures', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-23' });
  agg.eviSmart = extractEviSmartTotals(fixture('evismart-daily-sales-report.html'));
  const { html } = buildReport3Email(agg);

  assert.match(html, /September 2026 \(MTD\) vs\. Aug 2026/);
  // July is still the one older hardcoded baseline; August now comes from
  // the EviSmart email's own "MTD vs Last Month Comparison" table.
  assert.doesNotMatch(html, /Jun%202026/); // chart starts in July
  assert.match(html, /Jul%202026/);
  assert.match(html, /Aug%202026/);
  assert.doesNotMatch(html, /12059\.06/); // June not plotted
  assert.match(html, /99668\.9/); // July booked
  assert.match(html, /66311\.9/); // July billed
  assert.match(html, /157654\.32/); // August booked (EviSmart)
  assert.match(html, /145872\.42/); // August billed (EviSmart)
  assert.doesNotMatch(html, /147772\.4/); // old hardcoded August billed is gone
  // Current month, real September MTD, straight from the real EviSmart
  // Daily Sales Report fixture (121610.28 booked, 124786.97 billed).
  assert.match(html, /September%202026%20\(MTD\)/);
  assert.match(html, /121610\.28/); // September MTD booked
  assert.match(html, /124786\.97/); // September MTD billed
  assert.doesNotMatch(html, /Weekly Booked vs\. Billed Revenue/);

  // Report #1 no longer carries the chart or a month-over-month
  // comparison at all — moved entirely to Report #3 per Ben
  // Silberstein's formal spec, 2026-09-19.
  const { html: r1Html } = buildReport1Email(agg);
  assert.doesNotMatch(r1Html, /Booked &amp; Billed by Month/);
  assert.doesNotMatch(r1Html, /Pace vs\./);
});

test('Report #3\'s "This Month vs. Last Month" KPI cards show value for both periods, the numerical change, and the % change, from real EviSmart MTD figures', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-23' });
  agg.eviSmart = extractEviSmartTotals(fixture('evismart-daily-sales-report.html'));
  const { html } = buildReport3Email(agg);

  // Booked: EviSmart MTD (121610.28) vs. August full month (157654.32).
  assert.match(html, /Aug 2026: \$157,654\.32/);
  assert.match(html, /-\$36,044\.04 \(-22\.9%\)/);
  // Billed: EviSmart MTD (124786.97) vs. EviSmart's August full month (145872.42).
  assert.match(html, /Aug 2026: \$145,872\.42/);
  assert.match(html, /-\$21,085\.45 \(-14\.5%\)/);
  assert.match(html, /September 2026 \(MTD\) is real month-to-date, not a full month yet/);
});

test('Report #3 shows a clear notice instead of a fabricated comparison when today\'s EviSmart pull is unavailable', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-19' });
  agg.eviSmart = null;
  const { html } = buildReport3Email(agg);

  assert.match(html, /Today's EviSmart Daily Sales Report pull didn't come through, so this month's comparison isn't available/);
  assert.doesNotMatch(html, /quickchart\.io/);
});

test('email copy has no em dashes and no removed footer line, across all 3 separated reports', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-11' });
  const reports = [
    buildReport1Email(agg, []),
    buildReport2Email(agg),
    buildReport3Email(agg, [], []),
  ];

  for (const { html, subject } of reports) {
    assert.ok(!html.includes('—'), 'html should not contain an em dash character');
    assert.ok(!html.includes('&mdash;'), 'html should not contain an em dash entity');
    assert.ok(!html.includes('Generated automatically from Evident Labs'), 'old footer line should be gone');
    assert.ok(!html.includes('A PDF copy of this report is attached.'), 'PDF attachment was removed (user request, 2026-09-19) — footer should not reference it');
    assert.ok(!html.includes('Kings Highway'), 'Kings Highway should not appear anywhere in the email — removed from both the rep/brand breakdown and the header subtitle');
    assert.match(subject, /^(Daily Sales Report|Daily Sales by Sales Rep|Goal Progress Report) - /);
  }
});

test('Report #1/#2/#3 are three separate emails with distinct subjects (Ben Silberstein\'s requirement, 2026-09-19)', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-11' });
  const r1 = buildReport1Email(agg, []);
  const r2 = buildReport2Email(agg);
  const r3 = buildReport3Email(agg, [], []);

  assert.match(r1.subject, /^Daily Sales Report/);
  assert.match(r2.subject, /^Daily Sales by Sales Rep/);
  assert.match(r3.subject, /^Goal Progress Report/);

  // Each report's own content stays out of the other two's emails.
  assert.doesNotMatch(r2.html, /Booked Cases · /);
  assert.doesNotMatch(r2.html, /Goal Progress/);
  assert.doesNotMatch(r3.html, /By Sales Rep/);
  assert.doesNotMatch(r1.html, /Booked &amp; Billed by Month/);
  assert.doesNotMatch(r1.html, /By Sales Rep/);
  assert.doesNotMatch(r1.html, /Goal Progress/);
});

test('buildCombinedLeadershipEmail merges all 3 reports into one email with one subject (leadership request, 2026-09-23)', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-11' });
  agg.eviSmart = extractEviSmartTotals(fixture('evismart-daily-sales-report-sep22-populated.html'));
  const repGoals = [
    { repName: 'William Alexander', goals: [{ title: '36 New Doctors by Dec 2026', metric: 'new_doctors', target: 36, current_value: 3, progress_pct: 8 }] },
  ];
  const { subject, html, sheetRow } = buildCombinedLeadershipEmail(agg, [], repGoals, {});

  assert.match(subject, /^Daily Leadership Dashboard - /);
  // All 3 reports' real content present in the one email.
  assert.match(html, /Booked Cases · /);
  assert.match(html, /YTD Sales Value Total/);
  assert.doesNotMatch(html, /By Sales Rep/);
  assert.match(html, /William Alexander/);
  assert.doesNotMatch(html, /James Delaney/);
  assert.match(html, /36 New Doctors by Dec 2026/);
  assert.match(html, /\$2\.7M YTD Sales Value Total Goal/);
  // No "Leadership Sales Summary" heading (user request, 2026-09-23) and
  // no separate "Goal Tracking" divider — goals render inline under each
  // rep's own MTD cards instead.
  assert.doesNotMatch(html, /Leadership Sales Summary/);
  assert.match(html, /Sales Performance by Representative/);
  assert.doesNotMatch(html, /Goal Tracking/);

  // Reordered layout (user request, 2026-09-23): essential headline
  // numbers first — Today/MTD/YTD cards, the $2.7M goal, then the trend
  // chart + This Month vs. Last Month KPI cards right below it, all at
  // the top with no section heading — with the long
  // customer-by-customer detail table moved to the very end, after Sales
  // Performance by Rep (where James's goal now lives, right under his
  // own MTD cards).
  const goalIdx = html.indexOf('$2.7M YTD Sales Value Total Goal');
  const kpiIdx = html.indexOf('vs. Aug 2026');
  const repIdx = html.indexOf('Sales Performance by Representative');
  const jamesGoalIdx = html.indexOf('36 New Doctors by Dec 2026');
  const jamesMtdIdx = html.lastIndexOf('MTD Booked', jamesGoalIdx);
  const customerTableIdx = html.indexOf("Booked Cases · ");
  assert.ok(goalIdx > 0 && kpiIdx > goalIdx, 'KPI trend/comparison section should come right after the $2.7M goal bar');
  assert.ok(kpiIdx < repIdx, 'headline section (incl. KPI) should come before Sales Performance by Representative');
  assert.ok(repIdx < jamesMtdIdx && jamesMtdIdx < jamesGoalIdx, 'the rep\'s own goal (William\'s here) should render right after his own MTD cards, inside the Sales Performance by Representative section');
  assert.ok(jamesGoalIdx < customerTableIdx, 'the long customer-detail table should be the very last section');

  // sheetRow (needed for the daily history log) still comes through,
  // same as Report #1's own standalone sheetRow.
  assert.equal(sheetRow.date, '2026-09-11');
  assert.equal(sheetRow.company_daily_booked_value, agg.companyDailyBooked);
});

test('buildReport2Body places each rep\'s own goal bars directly under their MTD cards, not a shared section', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-11' });
  const repGoals = [
    { repName: 'William Alexander', goals: [{ title: '36 New Doctors by Dec 2026', metric: 'new_doctors', target: 36, current_value: 3, progress_pct: 8 }] },
  ];
  const { html } = buildReport2Email(agg, repGoals);

  assert.match(html, /36 New Doctors by Dec 2026/);
  // William's goal renders inside his own block, after his MTD cards and
  // before Frederick's block; no "no goals" note when he has one.
  const williamIdx = html.indexOf('William Alexander');
  const goalIdx = html.indexOf('36 New Doctors by Dec 2026');
  const fredIdx = html.indexOf('Frederick Zareh');
  assert.ok(williamIdx < goalIdx && goalIdx < fredIdx, 'William\'s goal renders right after his own MTD cards');
  assert.doesNotMatch(html, /No active goals/);

  const { html: noGoalsHtml } = buildReport2Email(agg, []);
  assert.match(noGoalsHtml, /No active goals for William this period\./);
});

test('extractDailyBookedCustomerNames pulls row-level Customer Name values, dropping the blank totals row', () => {
  const names = extractDailyBookedCustomerNames(fixture('daily-booked-james.html'));
  assert.deepEqual(names, ['DR BRIAN GOLD']);
});

test('extractCaseTotals reads the totals row into { count, billed, wip, value, hasData }', () => {
  const totals = extractCaseTotals(fixture('daily-booked-james.html'));
  assert.deepEqual(totals, { count: 1, billed: 0, wip: 117, value: 117, hasData: true });
});

test('extractCaseTotals returns a real zero with hasData:false when there is no real data', () => {
  const totals = extractCaseTotals(fixture('daily-booked-william-nodata.html'));
  assert.deepEqual(totals, { count: 0, billed: 0, wip: 0, value: 0, hasData: false });
});

test('extractBookingRows reads every real row from Daily Booking Report - Nadine, dropping the totals row', () => {
  const rows = extractBookingRows(fixture('company-daily-booked-nadine.html'));
  assert.equal(rows.length, 94); // 95 total rows in the fixture minus 1 totals row
  assert.deepEqual(rows[0], { ref: '5569', customerName: 'SUNSET TERRACE', customerCode: 'A1267', value: 0, salesperson: '' });
  // Real row with a salesperson attributed — the last real data row in the fixture.
  assert.deepEqual(rows[rows.length - 1], { ref: '5663', customerName: 'Dr. ALBERTO GONZALEZ', customerCode: 'A1298', value: 0, salesperson: 'william' });
});

test('extractBilledRows reads every real row from Daily Billed Report - Nadine, dropping the totals row', () => {
  const rows = extractBilledRows(fixture('company-daily-billed-nadine.html'));
  assert.equal(rows.length, 34); // 35 total rows in the fixture minus 1 totals row
  assert.deepEqual(rows[0], { ref: '4067', customerName: 'WYCKOFF HOSPITAL', customerCode: 'A1292', value: 102.14, billedValue: 102.14, salesperson: '' });
  // Real row with a salesperson attributed and a blank (unbilled-this-row) billed value.
  assert.deepEqual(rows[rows.length - 1], { ref: '5663', customerName: 'Dr. ALBERTO GONZALEZ', customerCode: 'A1298', value: 0, billedValue: 0, salesperson: 'william' });
});

test('extractBookingRows / extractBilledRows return an empty array when there is no real data', () => {
  assert.deepEqual(extractBookingRows('<TABLE><TR><TD>No data was returned, Please double check your filters</TABLE>'), []);
  assert.deepEqual(extractBilledRows('<TABLE><TR><TD>No data was returned, Please double check your filters</TABLE>'), []);
});

test('extractDailyBookedCustomerNames returns an empty array when there is no real data', () => {
  const names = extractDailyBookedCustomerNames(fixture('daily-booked-william-nodata.html'));
  assert.deepEqual(names, []);
});

test('extractEviSmartTotals reads all 6 real rows from a real EviSmart Daily Sales Report Totals table', () => {
  const totals = extractEviSmartTotals(fixture('evismart-daily-sales-report.html'));
  assert.deepEqual(totals, {
    dailyBookedCount: 0,
    dailyBookedValue: 0,
    dailyBilledValue: 124.00,
    mtdBookedCount: 1292,
    mtdBookedValue: 121610.28,
    mtdBilledValue: 124786.97,
    ytdTotalSalesValue: 388621.46,
    ytdBilledValue: 337992.27,
    lastMonth: { monthName: 'August', booked: 157654.32, billed: 145872.42 },
    repMtd: null, // this older real email has no "MTD by sales rep" table
    dailyCustomers: [],
    cumulativeAsOf: '23 Sep',
  });
});

test('extractEviSmartTotals reads YTD Total Sales when its cell has nested <br><span> billed-only markup (real Sept 25 email, format change)', () => {
  const totals = extractEviSmartTotals(fixture('evismart-daily-sales-report-sep25-nested-ytd.html'));
  assert.equal(totals.ytdTotalSalesValue, 414191.25);
  assert.equal(totals.ytdBilledValue, 364592.55);
});

test('Report #3 shows a notice (no invented baseline) when the EviSmart email has no last-month column', () => {
  const noComparison = fixture('evismart-daily-sales-report.html').replace(/<h3[^>]*>MTD vs Last Month Comparison<\/h3>[\s\S]*?<\/table>/, '');
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-23' });
  agg.eviSmart = extractEviSmartTotals(noComparison);
  assert.equal(agg.eviSmart.lastMonth, null);
  const { html } = buildReport3Email(agg);
  assert.match(html, /Last month's totals weren't included in today's EviSmart Daily Sales Report/);
  assert.doesNotMatch(html, /quickchart\.io/);
});

test('extractEviSmartTotals returns null (not fabricated zeros) when the Totals table is absent — a real "could not run" failure send', () => {
  const totals = extractEviSmartTotals('<h2>EviSmart Daily Sales Report</h2><p>Could not run: not logged in.</p>');
  assert.equal(totals, null);
});

test('Report #3 shows no "surpassed last month" note when combined booked+billed MTD is actually behind last month (real Sept 23 fixture)', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-23' });
  agg.eviSmart = extractEviSmartTotals(fixture('evismart-daily-sales-report.html'));
  // Sanity check this fixture really is a decline: $121,610.28 + $124,786.97
  // MTD vs. $157,654.32 + $145,872.42 last month.
  assert.ok(agg.eviSmart.mtdBookedValue + agg.eviSmart.mtdBilledValue < agg.eviSmart.lastMonth.booked + agg.eviSmart.lastMonth.billed);
  const { html } = buildReport3Email(agg);
  assert.doesNotMatch(html, /surpassed last month/);
});

test('Report #3 shows a happy, business-formal "surpassed last month" note with the real $ and % when combined booked+billed MTD genuinely grew (real Sept 29 "corrected" fixture)', () => {
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-29' });
  agg.eviSmart = extractEviSmartTotals(fixture('evismart-daily-sales-report-sep29-corrected.html'));
  const current = agg.eviSmart.mtdBookedValue + agg.eviSmart.mtdBilledValue; // 161203.71 + 162294.86
  const previous = agg.eviSmart.lastMonth.booked + agg.eviSmart.lastMonth.billed; // 157169.21 + 145509.42
  assert.ok(current > previous, 'fixture should be a real, genuine surplus');
  const { html } = buildReport3Email(agg);
  assert.match(html, /We have now surpassed last month by/);
  assert.match(html, /\$20,819\.94/); // current - previous, to the cent
  assert.match(html, /6\.9%/); // real pct change, one decimal
});

test('combined email explains where the numbers come from, and flags cumulative figures dated after the report day', () => {
  const sep22 = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-22' });
  sep22.eviSmart = extractEviSmartTotals(fixture('evismart-daily-sales-report-sep22-populated.html'));
  const { html } = buildCombinedLeadershipEmail(sep22, [], [], {});
  assert.match(html, /Where these numbers come from/);
  assert.match(html, /Booked counts cases by arrival date, from Evident&#39;s 8 PM daily emails/);
  assert.match(html, /their own Evident emails/);
  assert.doesNotMatch(html, /come from the EviSmart Daily Sales Report/);
  const arrivalsDay = { ...sep22, eviSmart: { ...sep22.eviSmart, bookedSource: 'arrivals' } };
  assert.match(buildCombinedLeadershipEmail(arrivalsDay, [], [], {}).html, /counts cases by arrival date, from Evident&#39;s next-morning &quot;Daily Arrivals by Day&quot; report/);
  assert.match(html, /as of 23 Sep, the most recent full EviSmart pull\. Daily figures are for 22 Sep\./);
  // Source note is the last thing in the body, after the customer table.
  assert.ok(html.indexOf("Booked Cases · ") < html.indexOf('Where these numbers come from'));

  // Same-day pull: the source note shows, but no as-of warning.
  const sep23 = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-23' });
  sep23.eviSmart = extractEviSmartTotals(fixture('evismart-daily-sales-report.html'));
  const { html: html23 } = buildCombinedLeadershipEmail(sep23, [], [], {});
  assert.match(html23, /Where these numbers come from/);
  assert.doesNotMatch(html23, /the most recent full EviSmart pull/);
});

test('extractEviSmartTotals reads the newer end-of-day EviSmart layout (real Sept 23 email: numbered sections, last month inside Totals, 4-column customer table)', () => {
  const totals = extractEviSmartTotals(fixture('evismart-daily-sales-report-sep23-eod.html'));
  assert.equal(totals.dailyBookedCount, 108);
  assert.equal(totals.dailyBookedValue, 9800.62);
  assert.equal(totals.dailyBilledValue, 10724.89);
  assert.equal(totals.mtdBookedCount, 1399);
  assert.equal(totals.mtdBookedValue, 131958.86);
  assert.equal(totals.mtdBilledValue, 136113.86);
  assert.equal(totals.ytdTotalSalesValue, 398886.04);
  assert.equal(totals.ytdBilledValue, 348956.16); // from "(billed-only: $348,956.16)"
  assert.deepEqual(totals.lastMonth, { monthName: 'August', booked: 157654.32, billed: 145509.42 });
  assert.equal(totals.cumulativeAsOf, null); // same-day figures, no as-of caveat

  // 53 customers; the "Total (53 customers)" row is not counted as one.
  assert.equal(totals.dailyCustomers.length, 53);
  assert.deepEqual(totals.dailyCustomers[0], { name: 'A10101 - AIM TEST', count: 3, value: 0 });
  assert.ok(totals.dailyCustomers.every((c) => !/^Total/i.test(c.name)));
  assert.equal(totals.dailyCustomers.reduce((n, c) => n + c.count, 0), 108);
  assert.equal(Math.round(totals.dailyCustomers.reduce((n, c) => n + c.value, 0) * 100) / 100, 9800.62);
});

test('extractEviSmartTotals reads a real "(corrected)" resend layout (Sep 29 2026): "Last month (August 2026) booked/billed" row order, and a bare "$X ($Y)" YTD billed-only bracket with no "billed-only:" label text', () => {
  const totals = extractEviSmartTotals(fixture('evismart-daily-sales-report-sep29-corrected.html'));
  assert.equal(totals.dailyBookedCount, 97);
  assert.equal(totals.dailyBookedValue, 7562.31);
  assert.equal(totals.dailyBilledValue, 7896.45);
  assert.equal(totals.mtdBookedCount, 1767);
  assert.equal(totals.mtdBookedValue, 161203.71);
  assert.equal(totals.mtdBilledValue, 162294.86);
  assert.equal(totals.ytdTotalSalesValue, 428022.38);
  assert.equal(totals.ytdBilledValue, 373694.16);
  assert.deepEqual(totals.lastMonth, { monthName: 'August', booked: 157169.21, billed: 145509.42 });
});

test('eviSmartSubjectDate reads the business date from a real EviSmart subject', () => {
  assert.equal(eviSmartSubjectDate('EviSmart Daily Sales Report - 23 September 2026'), '2026-09-23');
  assert.equal(eviSmartSubjectDate('EviSmart Daily Sales Report - 2 October 2026'), '2026-10-02');
  assert.equal(eviSmartSubjectDate('EviSmart Daily Sales Report - could not run (not logged in)'), null);
});

test('eviSmartSubjectDate also reads the "Month D, YYYY" subject format (real send, 2026-09-26)', () => {
  assert.equal(eviSmartSubjectDate('EviSmart Daily Sales Report - September 25, 2026'), '2026-09-25');
  assert.equal(eviSmartSubjectDate('EviSmart Daily Sales Report - October 2, 2026'), '2026-10-02');
  assert.equal(eviSmartSubjectDate('EviSmart Daily Sales Report - September 25 2026'), '2026-09-25');
});

test('eviSmartSubjectDate reads an abbreviated month with a "FINAL SUMMARY:" prefix (real send, 2026-09-28)', () => {
  assert.equal(eviSmartSubjectDate('FINAL SUMMARY: EviSmart Daily Sales Report - Sep 28, 2026'), '2026-09-28');
  assert.equal(eviSmartSubjectDate('EviSmart Daily Sales Report - Oct 2, 2026'), '2026-10-02');
  assert.equal(eviSmartSubjectDate('EviSmart Daily Sales Report - 5 Jan 2027'), '2027-01-05');
});

test('extractEviSmartTotals reads the real "FINAL SUMMARY" consolidated layout (bold label/value cells, real send 2026-09-28)', () => {
  const html = fixture('evismart-daily-sales-report-sep28-final-summary.html');
  const totals = extractEviSmartTotals(html);
  assert.equal(totals.dailyBookedValue, 5332.98);
  assert.equal(totals.dailyBilledValue, 1518.16);
  assert.equal(totals.mtdBookedValue, 152932.06);
  // The real bug: MTD Billed's label/value cells are wrapped in <b>, and
  // the label now carries "(Sep 2026, company total, Report #40)" after
  // it - both broke the old bold-free, exact-label regex.
  assert.equal(totals.mtdBilledValue, 154783.41);
  assert.equal(totals.ytdTotalSalesValue, 419750.73);
});

test('pickEviSmartForDate uses only an email dated for the report day and sent after that day ended (real 22/23 Sep sends)', () => {
  const at = (iso) => new Date(iso).getTime();
  const msgs = [
    // Real send times (Eastern), subjects and contents from 22-23 Sep 2026.
    { subject: 'EviSmart Daily Sales Report - 23 September 2026', html: fixture('evismart-daily-sales-report-sep23-eod.html'), internalDate: at('2026-09-23T21:31:33-04:00') },
    { subject: 'EviSmart Daily Sales Report - 22 September 2026', html: fixture('evismart-daily-sales-report-sep22-populated.html'), internalDate: at('2026-09-23T14:31:18-04:00') },
    { subject: 'EviSmart Daily Sales Report - 23 September 2026', html: fixture('evismart-daily-sales-report.html'), internalDate: at('2026-09-23T08:14:33-04:00') },
    { subject: 'EviSmart Daily Sales Report - could not run (2026-09-23)', html: '<p>could not run</p>', internalDate: at('2026-09-23T09:51:48-04:00') },
  ];
  // 23 Sep: the 9:31 PM end-of-day send, not the early-morning $0 pull.
  assert.equal(pickEviSmartForDate(msgs, '2026-09-23').dailyBookedValue, 9800.62);
  // 22 Sep: the corrected resend sent the next afternoon.
  assert.equal(pickEviSmartForDate(msgs, '2026-09-22').dailyBookedValue, 8414.19);
  // Only the early-day pull exists: no usable pull, not a guess.
  assert.equal(pickEviSmartForDate([msgs[2]], '2026-09-23'), null);
  // A different day's report is never used.
  assert.equal(pickEviSmartForDate([msgs[0]], '2026-09-24'), null);
});

test("repKeyFromSalesperson matches Evident's truncated salesperson labels (real 'james dela' / 'william'), not just an exact 'james'", () => {
  assert.equal(repKeyFromSalesperson('james dela'), 'james');
  assert.equal(repKeyFromSalesperson('James Delaney'), 'james');
  assert.equal(repKeyFromSalesperson(' william '), 'william');
  assert.equal(repKeyFromSalesperson(''), null);
  assert.equal(repKeyFromSalesperson(undefined), null);
  assert.equal(repKeyFromSalesperson('jamesbond-not-a-rep x'), null);
});

test("'james dela' rows still parse, but James has no card on the dashboard any more (removed 2026-12-04)", () => {
  const html = fixture('company-daily-booked-nadine-sep23-james.html');
  const rows = extractBookingRows(html);
  assert.ok(rows.some((r) => r.salesperson === 'james dela' && r.ref === '6139'));
  const agg = parseAndAggregate(ALL_MESSAGES, { runDate: '2026-09-23' });
  agg.companyDailyBookedRows = rows;
  const { html: report } = buildReport2Email(agg);
  assert.doesNotMatch(report, /James Delaney/);
  assert.match(report, /William Alexander/);
});

test('applyEmailMtdTotals: company MTD Booked/Billed come from the two Evident emails, not EviSmart (real 25 Sep: Billed differed by $1,443.00)', () => {
  const eviSmart = { dailyBookedValue: 1, mtdBookedCount: 1399, mtdBookedValue: 147242.08, mtdBilledValue: 151750.25, lastMonth: { booked: 9, billed: 9 } };
  const agg = { companyMtdBooked: 147242.08, companyMtdBilled: 153193.25, missing: [] };
  const out = applyEmailMtdTotals(eviSmart, agg);
  assert.equal(out.mtdBilledValue, 153193.25);
  assert.equal(out.mtdBookedValue, 147242.08);
  // No MTD case count: EviSmart's comes from Report #92, which Elizabeth
  // said not to use (2026-10-02), and the Evident emails carry none.
  assert.equal(out.mtdBookedCount, null);
  assert.deepEqual(out.lastMonth, { booked: 9, billed: 9 });
  assert.equal(eviSmart.mtdBilledValue, 151750.25, 'input is not mutated');
});

test('applyEmailMtdTotals: a missing booked email shows N/A (never EviSmart #92); a missing billed email keeps EviSmart #40', () => {
  const eviSmart = { mtdBookedValue: 100, mtdBilledValue: 200 };
  const out = applyEmailMtdTotals(eviSmart, { companyMtdBooked: 0, companyMtdBilled: 250, missing: ['MTD Booked Daily Update'] });
  assert.equal(out.mtdBookedValue, null);
  assert.equal(out.mtdBilledValue, 250);
  const out2 = applyEmailMtdTotals(eviSmart, { companyMtdBooked: 150, companyMtdBilled: 0, missing: ['Daily MTD Total Billed'] });
  assert.equal(out2.mtdBookedValue, 150);
  assert.equal(out2.mtdBilledValue, 200);
});

test('applyEmailMtdTotals: with no EviSmart email, every Evident-sourced figure still shows and only Daily Billed is unavailable; a real $0 from the emails is respected', () => {
  const noEs = applyEmailMtdTotals(null, { companyMtdBooked: 14362.31, companyDailyBooked: 4775.97, companyDailyBookedCount: 9, companyMtdBilled: 12850.78, companyYtdBilled: 395713.21, missing: [] });
  assert.equal(noEs.dailyBilledMissing, true);
  assert.equal(noEs.dailyBilledValue, null);
  assert.equal(noEs.mtdBookedValue, 14362.31);
  assert.equal(noEs.mtdBilledValue, 12850.78);
  assert.equal(noEs.dailyBookedValue, 4775.97);
  assert.equal(noEs.ytdTotalSalesValue, 395713.21);
  assert.equal(applyEmailMtdTotals({ dailyBilledValue: 1 }, { companyMtdBooked: 1, companyMtdBilled: 1, missing: [] }).dailyBilledMissing, undefined);
  const out = applyEmailMtdTotals({ mtdBookedValue: 100, mtdBilledValue: 200 }, { companyMtdBooked: 0, companyMtdBilled: 0, missing: [] });
  assert.equal(out.mtdBookedValue, 0);
  assert.equal(out.mtdBilledValue, 0);
});
