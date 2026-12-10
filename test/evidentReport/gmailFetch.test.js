const test = require('node:test');
const assert = require('node:assert/strict');
const { sleep } = require('../../src/services/evidentReport/gmailFetch');

test('sleep resolves after approximately the requested delay', async () => {
  const start = Date.now();
  await sleep(30);
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 25, `expected at least ~30ms to pass, got ${elapsed}ms`);
});

test('sleep(0) resolves immediately without hanging the test', async () => {
  await sleep(0);
  assert.ok(true);
});

test('the EviSmart search accepts both accounts that send the report, and no other sender', () => {
  const { EVISMART_SENDERS, EVISMART_QUERY } = require('../../src/services/evidentReport/gmailFetch');
  assert.deepEqual(EVISMART_SENDERS, ['media@aimdentallab.com', 'valearningcenterphilippines@gmail.com']);
  assert.equal(EVISMART_QUERY, 'from:(media@aimdentallab.com OR valearningcenterphilippines@gmail.com) subject:"EviSmart Daily Sales Report" newer_than:5d');
});

// 2026-11-27: every Leadership Dashboard run failed with Gmail's "Quota
// exceeded ... Units per minute per user" once Evident's extra scheduled
// reports pushed the 5-day fetch past Google's per-minute limit.
test('a Gmail per-minute quota error waits and retries instead of failing the whole run', async () => {
  const { withQuotaRetry } = require('../../src/services/evidentReport/gmailFetch');
  const quota = Object.assign(new Error("Quota exceeded for quota metric 'Total Query Cost' and limit 'Units per minute per user'"), { code: 429 });
  let calls = 0;
  const waits = [];
  const result = await withQuotaRetry(async () => { calls += 1; if (calls < 3) throw quota; return 'ok'; }, { wait: async (ms) => { waits.push(ms); } });
  assert.equal(result, 'ok');
  assert.equal(calls, 3);
  assert.equal(waits.length, 2);
  assert.ok(waits.every((ms) => ms >= 60000), 'waits out the rest of the minute');
});

test('a quota error reported as 403 rateLimitExceeded is retried too', async () => {
  const { withQuotaRetry } = require('../../src/services/evidentReport/gmailFetch');
  const err = Object.assign(new Error('User Rate Limit Exceeded'), { code: 403, errors: [{ reason: 'userRateLimitExceeded' }] });
  let calls = 0;
  const result = await withQuotaRetry(async () => { calls += 1; if (calls === 1) throw err; return 'ok'; }, { wait: async () => {} });
  assert.equal(result, 'ok');
  assert.equal(calls, 2);
});

test('other Gmail errors are not retried', async () => {
  const { withQuotaRetry } = require('../../src/services/evidentReport/gmailFetch');
  let calls = 0;
  await assert.rejects(withQuotaRetry(async () => { calls += 1; throw Object.assign(new Error('invalid_grant'), { code: 400 }); }, { wait: async () => {} }), /invalid_grant/);
  assert.equal(calls, 1);
});

test('gives up after a few quota retries so a run cannot hang forever', async () => {
  const { withQuotaRetry } = require('../../src/services/evidentReport/gmailFetch');
  let calls = 0;
  await assert.rejects(withQuotaRetry(async () => { calls += 1; throw Object.assign(new Error('Quota exceeded'), { code: 429 }); }, { wait: async () => {} }), /Quota exceeded/);
  assert.equal(calls, 4);
});

// 10 Dec 2026: Gmail held back the 1.1 MB "YTD Booked Cases - Nadine" body
// (attachmentId, no data), the reader fell back to the snippet, and
// Frederick's and Yoel's reports were stopped.
test('a large HTML body Gmail holds back is fetched by its attachmentId', async () => {
  const { readSubjectAndHtml, findHtmlAttachmentId } = require('../../src/services/evidentReport/gmailFetch');
  const b64 = (s) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
  const big = {
    id: 'm1',
    snippet: 'YTD Booked Cases - Nadine date (arrival)>=YTD',
    payload: {
      mimeType: 'multipart/mixed',
      headers: [{ name: 'Subject', value: 'YTD Booked Cases - Nadine' }],
      parts: [{ mimeType: 'text/html', body: { size: 1100000, attachmentId: 'att-1' } }],
    },
  };
  const asked = [];
  const gmail = { users: { messages: { attachments: { get: async (p) => { asked.push(p); return { data: { data: b64('<table><tr><th>Ref</th></tr></table>') } }; } } } } };
  assert.equal(findHtmlAttachmentId(big.payload), 'att-1');
  assert.deepEqual(await readSubjectAndHtml(gmail, big), { subject: 'YTD Booked Cases - Nadine', html: '<table><tr><th>Ref</th></tr></table>' });
  assert.deepEqual(asked, [{ userId: 'me', messageId: 'm1', id: 'att-1' }]);

  // Inline HTML is used as before, with no extra call.
  const small = { id: 'm2', payload: { mimeType: 'text/html', headers: [{ name: 'Subject', value: 'Daily Booking Report - Nadine' }], body: { data: b64('<p>hi</p>') } } };
  assert.deepEqual(await readSubjectAndHtml(gmail, small), { subject: 'Daily Booking Report - Nadine', html: '<p>hi</p>' });
  assert.equal(asked.length, 1);

  // A real attached .html file is not the body.
  const withFile = { ...big, payload: { ...big.payload, parts: [{ mimeType: 'text/html', filename: 'x.html', body: { attachmentId: 'att-2' } }] } };
  assert.equal(findHtmlAttachmentId(withFile.payload), null);

  // A failed fetch falls back to the snippet instead of stopping the run.
  const failing = { users: { messages: { attachments: { get: async () => { throw new Error('boom'); } } } } };
  assert.deepEqual(await readSubjectAndHtml(failing, big), { subject: 'YTD Booked Cases - Nadine', html: big.snippet });
});
