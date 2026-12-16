// ===== Daily direct emails to the GNYDM contact owners =====
// Elizabeth/Ben, 2026-12-14: one separate email per person (never a group
// email) asking who they have contacted and who needs a follow-up, with one
// running list of the answers. This file adds to the project; Code.gs (the
// group status emails) is not changed by it.
//
// The running list is the "Contact Owner List" tab. Set "Contacted?" and
// "Next step" there from each reply: a contact stays in the daily email, also
// after a call, until the tracker says Won or Not interested, or "Next step" is
// "No follow-up needed" or "Send email for them". An owner with nobody left
// gets no email. An Owner typed in the list is kept (for a handover).
//
//   ownerSetUpList   builds or refreshes the tab. Sends nothing.
//   ownerPreview     sends the emails to media@ only.
//   ownerTurnOn      starts the weekday 9 AM New York emails.
//   ownerTurnOff     stops them.
//
// The AIM CRM sends the emails (user, 2026-12-15), from its own address with
// replies going to media@. Who gets each one, the CC (Melanie on Yoel's) and the
// BCC (execassistant@, media@) are fixed in the CRM: src/services/contactOwnerEmail.js.
// Script property OWNER_EMAIL_SECRET = CONTACT_OWNER_EMAIL_SECRET on Render.

var OWNER_LIST_TAB = 'Contact Owner List';
var OWNER_TZ = 'America/New_York';
var OWNER_CRM_URL = 'https://aim-crm-backend.onrender.com/api/cron/contact-owner-email';
var OWNER_SUBJECT = 'Your GNYDM show contacts';
// `from`: the addresses whose replies count for that owner. `daily: false`: on the
// running list, but no daily email (Frederick: user, 2026-12-16).
var OWNERS = [
  { key: 'Usher', from: ['ushyklein8@gmail.com'] },
  { key: 'Yoel', from: ['yoel@khdentallab.com', 'yklein@aimdentallab.com', 'melai.rom@gmail.com'] },
  { key: 'Stephen', from: ['stephenm@aimdentallab.com'] },
  { key: 'Frederick', from: ['frederick@aimdentallab.com'], daily: false }
];
// Running list layout: a summary per owner on top, then one row per contact.
var OWNER_SUMMARY_ROW = 2;
var OWNER_HEAD_ROW = 8;
var OWNER_HEADERS = ['Contact', 'Owner', 'Practice', 'Phone', 'Email', 'Priority', 'Contacted?', 'Date contacted', 'Next step', 'What they said', 'Last reply', 'Status'];
var OWNER_NEXT = ['Owner will follow up', 'Send email for them', 'No follow-up needed'];

// ---- Plain logic (no Google services) ----

function ownerOf_(name, leadSource, usherNames, yoelNames) {
  if (usherNames.indexOf(name) >= 0) return 'Usher';
  if (yoelNames.indexOf(name) >= 0) return 'Yoel';
  var s = String(leadSource || '').toLowerCase();
  for (var i = 0; i < OWNERS.length; i++) if (s.indexOf(OWNERS[i].key.toLowerCase()) === 0) return OWNERS[i].key;
  return '';
}

function ownerStatus_(contacted, next) {
  if (next === 'No follow-up needed') return 'No follow-up needed';
  if (next === 'Send email for them') return 'Needs an email from us';
  if (contacted === 'Yes') return 'Contacted, still open';
  if (next === 'Owner will follow up') return 'Owner is following up';
  return 'Waiting for reply';
}

// Still needs an answer from the owner.
function ownerIsOpen_(c) {
  var s = ownerStatus_(c.contacted, c.next);
  return s !== 'No follow-up needed' && s !== 'Needs an email from us';
}

function ownerEsc_(s) {
  return String(s === null || s === undefined ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// The new part of a reply, without the quoted email under it (the quote names
// every contact, so it would match them all). Some people type their answers
// inside the quoted list instead (Yoel, 2026-12-15); then each answer is
// returned as "Contact name: answer", under the name it was typed below.
function ownerNewText_(body, names) {
  var t = String(body || '').replace(/\r/g, '');
  var head = t.match(/^On [\s\S]{0,300}?wrote:[ \t]*$/m);
  var typed = function (s) { return s.split('\n').filter(function (l) { return !/^\s*>/.test(l); }).join('\n').replace(/\n{3,}/g, '\n\n').trim(); };
  if (!head) return typed(t);
  var above = typed(t.slice(0, head.index));
  var current = '', order = [], said = {};
  t.slice(head.index + head[0].length).split('\n').forEach(function (l) {
    var quoted = /^\s*>/.test(l);
    var line = l.replace(/^[\s>]+/, '').replace(/\*/g, '').trim();
    var named = (names || []).filter(function (n) { return line.toLowerCase().indexOf(n.toLowerCase()) === 0; })[0];
    if (named) { current = named; if (quoted || line.length === named.length) return; }
    if (quoted || !line) return;
    if (!said[current]) { said[current] = []; order.push(current); }
    said[current].push(line);
  });
  var inside = order.map(function (n) { return (n ? n + ': ' : '') + said[n].join(' / '); }).join('\n');
  return [above, inside].filter(String).join('\n');
}

// Lines of a reply that name a contact (by last name, or a one-word name).
function ownerLinesAbout_(text, name) {
  var parts = String(name).trim().split(/\s+/);
  var last = parts[parts.length - 1].replace(/[^A-Za-z-]/g, '');
  if (!last) return '';
  // Short names (Ye, Mai, Wu) must match the capitals too.
  var re = new RegExp('(^|[^A-Za-z])' + last + '([^A-Za-z]|$)', last.length <= 4 ? '' : 'i');
  return text.split('\n').filter(function (l) { return re.test(l); }).join(' / ').trim();
}

// { subject, html, open } for one owner, or null with nobody left to ask about.
function ownerBuildEmail_(owner, contacts, dateLabel) {
  var mine = contacts.filter(function (c) { return c.owner === owner.key; });
  var open = mine.filter(ownerIsOpen_);
  if (!open.length) return null;
  open.sort(function (a, b) { return (b.priority === 'High') - (a.priority === 'High'); });
  var first = open.filter(function (c) { return c.contacted !== 'Yes'; });
  var called = open.filter(function (c) { return c.contacted === 'Yes'; });
  var emailing = mine.filter(function (c) { return c.next === 'Send email for them'; });
  var one = open.length === 1;
  var intro = 'Here ' + (one ? 'is the contact' : 'are the ' + open.length + ' contacts') + ' from the Greater New York show under your name that still ' + (one ? 'needs' : 'need') + ' follow-up.';
  var q1 = 'Which contacts have you already called or reached out to?';
  var q2 = 'Which contacts would you like to take on, and which would you like us to follow up on by email?';
  var how = 'A short reply is enough, for example: "Called Dr. Smith, wants pricing. I will take Dr. Jones. Please email the rest."';
  var td = 'border-bottom:1px solid #e0e0e0;padding:7px 8px;vertical-align:top;';
  var th = 'background:#207290;color:#fff;text-align:left;padding:7px 8px;font-weight:bold;';
  var muted = function (s) { return '<span style="color:#b06000">' + s + '</span>'; };
  var table = function (title, list, lastHead, lastCell) {
    if (!list.length) return '';
    return '<p style="margin:18px 0 6px"><b>' + title + ' (' + list.length + ')</b></p><table style="border-collapse:collapse;width:100%;font-size:13px;margin:0 0 14px"><tr>'
      + ['Contact', 'Phone', lastHead].map(function (h) { return '<th style="' + th + '">' + h + '</th>'; }).join('') + '</tr>'
      + list.map(function (c) {
        return '<tr><td style="' + td + '"><b>' + ownerEsc_(c.name) + '</b>'
          + (c.priority === 'High' ? ' <span style="background:#f6aea9;padding:1px 6px;border-radius:8px;font-size:11px">High priority</span>' : '')
          + (c.practice ? '<br><span style="color:#5f6368;font-size:12px">' + ownerEsc_(c.practice) + '</span>' : '')
          + (c.next === 'Owner will follow up' ? '<br><span style="color:#207290;font-size:12px">You are taking this one</span>' : '')
          + '</td><td style="' + td + 'white-space:nowrap">' + (c.phone ? ownerEsc_(c.phone) : muted('None on file'))
          + '</td><td style="' + td + '">' + lastCell(c) + '</td></tr>';
      }).join('') + '</table>';
  };
  var html = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#202124;line-height:1.5;max-width:640px">'
    + '<p>Hi ' + ownerEsc_(owner.key) + ',</p><p>' + intro + '</p><p>Please reply to this email with:</p>'
    + '<ol style="margin:0 0 12px;padding-left:22px"><li style="margin-bottom:4px">' + q1 + '</li><li>' + q2 + '</li></ol>'
    + '<p>' + ownerEsc_(how) + '</p>'
    + table('Still need a first call', first, 'Email', function (c) { return c.email ? ownerEsc_(c.email) : muted('None on file'); })
    + table('Already called, follow-up still open', called, 'Last call', function (c) {
      return ownerEsc_(c.lastCall || 'Contacted') + (c.due ? '<br><span style="color:#5f6368;font-size:12px">Next follow-up: ' + ownerEsc_(c.due) + '</span>' : '');
    })
    + (emailing.length ? '<p style="font-size:13px;color:#5f6368"><b>We are following up by email:</b> ' + ownerEsc_(emailing.map(function (c) { return c.name; }).join(', ')) + '</p>' : '')
    + '</div>';
  return { subject: OWNER_SUBJECT + ': ' + (one ? '1 contact' : open.length + ' contacts') + ' to follow up (' + dateLabel + ')', html: html, open: open.length };
}

// ---- Sheet ----

function ownerNamesIn_(ss, tab) {
  var sh = ss.getSheetByName(tab);
  if (!sh || sh.getLastRow() < 2) return [];
  return sh.getRange(2, 2, sh.getLastRow() - 1, 1).getValues().map(function (r) { return String(r[0]).trim(); }).filter(String);
}

// Every contact in the Follow-Up Tracker, found by its column titles (row 5).
function ownerTrackerContacts_(ss) {
  var sh = ss.getSheetByName('Follow-Up Tracker');
  var v = sh.getRange(5, 1, sh.getLastRow() - 4, sh.getLastColumn()).getValues();
  var head = v[0].map(function (h) { return String(h).trim(); });
  var col = function (t) { var i = head.indexOf(t); if (i < 0) throw new Error('The Follow-Up Tracker has no "' + t + '" column'); return i; };
  var c = { name: col('Name'), practice: col('Company'), stage: col('Stage'), priority: col('Priority'), call: col('Call Status'), called: col('Last Called'), due: col('Next Follow-Up'), email: col('Email'), phone: col('Phone'), source: col('Lead Source') };
  var usher = ownerNamesIn_(ss, 'Usher'), yoel = ownerNamesIn_(ss, 'Yoel');
  return v.slice(1).filter(function (r) { return String(r[c.name]).trim(); }).map(function (r) {
    var name = String(r[c.name]).trim();
    var contacted = r[c.called] instanceof Date || r[c.call] === 'Spoke';
    var day = function (d, f) { return d instanceof Date ? Utilities.formatDate(d, ss.getSpreadsheetTimeZone(), f) : ''; };
    return { name: name, lastCall: [contacted ? r[c.call] : '', day(r[c.called], 'MMM d')].filter(String).join(', '), due: day(r[c.due], 'EEE, MMM d'), owner: ownerOf_(name, r[c.source], usher, yoel), practice: r[c.practice], phone: r[c.phone], email: r[c.email], priority: r[c.priority],
      contacted: contacted ? 'Yes' : 'No', date: r[c.called] instanceof Date ? r[c.called] : '', next: r[c.stage] === 'Not interested' || r[c.stage] === 'Won' ? 'No follow-up needed' : '' };
  });
}

function ownerReadList_(sh) {
  var n = sh.getLastRow() - OWNER_HEAD_ROW;
  if (n < 1) return [];
  return sh.getRange(OWNER_HEAD_ROW + 1, 1, n, OWNER_HEADERS.length).getValues().map(function (r, i) {
    return { row: OWNER_HEAD_ROW + 1 + i, name: String(r[0]).trim(), owner: r[1], practice: r[2], phone: r[3], email: r[4], priority: r[5], contacted: r[6], date: r[7], next: r[8], said: r[9] };
  }).filter(function (c) { return c.name; });
}

// Builds the tab the first time. Afterwards it only adds contacts that are new
// in the tracker and marks calls logged there; answers typed here are kept.
function ownerSetUpList() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(OWNER_LIST_TAB);
  if (!sh) {
    sh = ss.insertSheet(OWNER_LIST_TAB);
    sh.getRange(1, 1, 1, 6).setValues([['Owner', 'Contacts', 'Contacted', 'Still needs follow-up', 'Last reply', 'Latest replies']]).setFontWeight('bold').setBackground('#207290').setFontColor('#ffffff');
    OWNERS.forEach(function (o, i) {
      var r = OWNER_SUMMARY_ROW + i, from = OWNER_HEAD_ROW + 1;
      sh.getRange(r, 1, 1, 4).setValues([[o.key, '=COUNTIF($B$' + from + ':$B,A' + r + ')', '=COUNTIFS($B$' + from + ':$B,A' + r + ',$G$' + from + ':$G,"Yes")',
        '=B' + r + '-COUNTIFS($B$' + from + ':$B,A' + r + ',$L$' + from + ':$L,"No follow-up needed")']]);
    });
    sh.getRange(OWNER_HEAD_ROW, 1, 1, OWNER_HEADERS.length).setValues([OWNER_HEADERS]).setFontWeight('bold').setBackground('#207290').setFontColor('#ffffff');
    sh.setFrozenRows(OWNER_HEAD_ROW);
  }
  var have = {};
  ownerReadList_(sh).forEach(function (c) { have[c.name] = c; });
  var fresh = [];
  ownerTrackerContacts_(ss).forEach(function (c) {
    var old = have[c.name];
    if (!old) fresh.push(c);
    else {
      if (c.contacted === 'Yes' && old.contacted !== 'Yes') sh.getRange(old.row, 7, 1, 2).setValues([['Yes', c.date]]);
      // The tracker says closed (Won or Not interested): that wins.
      if (c.next && c.next !== old.next) sh.getRange(old.row, 9).setValue(c.next);
      if ((c.phone && !old.phone) || (c.email && !old.email)) sh.getRange(old.row, 4, 1, 2).setValues([[old.phone || c.phone, old.email || c.email]]);
    }
  });
  if (fresh.length) {
    var order = OWNERS.map(function (o) { return o.key; });
    fresh.sort(function (a, b) { return order.indexOf(a.owner) - order.indexOf(b.owner); });
    var start = Math.max(sh.getLastRow(), OWNER_HEAD_ROW) + 1;
    sh.getRange(start, 1, fresh.length, OWNER_HEADERS.length).setValues(fresh.map(function (c, i) {
      var r = start + i;
      return [c.name, c.owner, c.practice, c.phone, c.email, c.priority, c.contacted, c.date, c.next, '', '',
        '=IF(I' + r + '="No follow-up needed","No follow-up needed",IF(I' + r + '="Send email for them","Needs an email from us",IF(G' + r + '="Yes","Contacted, still open",IF(I' + r + '="Owner will follow up","Owner is following up","Waiting for reply"))))'];
    }));
    var list = function (vals) { return SpreadsheetApp.newDataValidation().requireValueInList(vals, true).build(); };
    sh.getRange(start, 7, fresh.length, 1).setDataValidation(list(['Yes', 'No']));
    sh.getRange(start, 9, fresh.length, 1).setDataValidation(list(OWNER_NEXT));
  }
  // Long replies are cut off in the cell (click it to read them), so the list
  // stays readable.
  sh.getRange(OWNER_SUMMARY_ROW, 6, OWNERS.length, 1).setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP);
  if (sh.getLastRow() > OWNER_HEAD_ROW) sh.getRange(OWNER_HEAD_ROW + 1, 10, sh.getLastRow() - OWNER_HEAD_ROW, 1).setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP);
  sh.setRowHeightsForced(OWNER_SUMMARY_ROW, OWNERS.length, 21);
  if (sh.getLastRow() > OWNER_HEAD_ROW) sh.setRowHeightsForced(OWNER_HEAD_ROW + 1, sh.getLastRow() - OWNER_HEAD_ROW, 21);
  SpreadsheetApp.flush();
  var orphan = ownerReadList_(sh).filter(function (c) { return !c.owner; }).map(function (c) { return c.name; });
  if (orphan.length) Logger.log('No owner, so nobody is asked about: ' + orphan.join(', '));
  return sh;
}

// Copies new replies into the list: the owner's latest replies on top, and any
// line naming a contact next to that contact. "Contacted?" is not guessed.
function ownerSaveReplies_(sh) {
  var props = PropertiesService.getScriptProperties();
  var contacts = ownerReadList_(sh);
  OWNERS.forEach(function (o, i) {
    var key = 'owner_reply_' + o.key;
    var since = Number(props.getProperty(key) || 0), newest = since;
    var found = [];
    GmailApp.search('from:(' + o.from.join(' OR ') + ') newer_than:7d').forEach(function (t) {
      t.getMessages().forEach(function (m) {
        var sender = m.getFrom().toLowerCase();
        if (!o.from.some(function (a) { return sender.indexOf(a) >= 0; }) || m.getDate().getTime() <= since) return;
        var text = ownerNewText_(m.getPlainBody(), contacts.map(function (c) { return c.name; }));
        var about = contacts.filter(function (c) { return (text + ' ' + m.getSubject()).toLowerCase().indexOf(c.name.toLowerCase()) >= 0; });
        if (!/GNYDM|show contacts/i.test(m.getSubject()) && !about.length) return;
        found.push({ date: m.getDate(), text: text });
      });
    });
    found.sort(function (a, b) { return a.date - b.date; }).forEach(function (f) {
      var day = Utilities.formatDate(f.date, OWNER_TZ, 'MMM d');
      contacts.filter(function (c) { return c.owner === o.key; }).forEach(function (c) {
        var line = ownerLinesAbout_(f.text, c.name);
        if (!line) return;
        c.said = day + ': ' + line + (c.said ? '\n' + c.said : '');
        sh.getRange(c.row, 10, 1, 2).setValues([["'" + c.said, f.date]]);
      });
      var cell = sh.getRange(OWNER_SUMMARY_ROW + i, 5, 1, 2);
      var before = cell.getValues()[0][1];
      cell.setValues([[f.date, "'" + (day + ': ' + f.text + (before ? '\n\n' + before : '')).slice(0, 4000)]]);
      newest = Math.max(newest, f.date.getTime());
    });
    if (newest > since) props.setProperty(key, String(newest));
  });
}

// ---- Sending ----

function ownerPost_(owner, mail, preview) {
  var secret = PropertiesService.getScriptProperties().getProperty('OWNER_EMAIL_SECRET');
  if (!secret) throw new Error('the OWNER_EMAIL_SECRET script property is not set');
  var res = UrlFetchApp.fetch(OWNER_CRM_URL, { method: 'post', contentType: 'application/json', headers: { 'x-owner-secret': secret }, muteHttpExceptions: true,
    payload: JSON.stringify({ owner: owner, subject: mail.subject, html: mail.html, preview: preview }) });
  if (res.getResponseCode() !== 200) throw new Error('the CRM answered ' + res.getResponseCode());
  return JSON.parse(res.getContentText()).outcome;
}

function ownerSend_(preview) {
  var now = new Date();
  var sh = ownerSetUpList();
  // A problem reading replies must not stop the day's emails.
  try { ownerSaveReplies_(sh); } catch (e) { Logger.log('Replies were not copied: ' + e.message); }
  var live = {};
  ownerTrackerContacts_(SpreadsheetApp.getActiveSpreadsheet()).forEach(function (c) { live[c.name] = c; });
  var contacts = ownerReadList_(sh);
  contacts.forEach(function (c) { var t = live[c.name]; if (t) { c.lastCall = t.lastCall; c.due = t.due; } });
  var label = Utilities.formatDate(now, OWNER_TZ, 'EEE, MMM d');
  var today = Utilities.formatDate(now, OWNER_TZ, 'yyyy-MM-dd');
  var props = PropertiesService.getScriptProperties();
  var failed = [];
  OWNERS.forEach(function (o) {
    if (o.daily === false) return;
    var sentKey = 'owner_sent_' + o.key;
    if (!preview && props.getProperty(sentKey) === today) return;
    var mail = ownerBuildEmail_(o, contacts, label);
    if (!mail) { Logger.log(o.key + ': nobody left to ask about, no email'); return; }
    try {
      var outcome = ownerPost_(o.key, mail, preview);
      if (!preview) props.setProperty(sentKey, today);
      Logger.log(o.key + ': ' + outcome + ', ' + mail.open + ' contacts');
    } catch (e) { failed.push(o.key + ' (' + e.message + ')'); }
  });
  if (failed.length) throw new Error('Not sent: ' + failed.join(', '));
}

function ownerPreview() { ownerSend_(true); }

// Run by the timer. Weekdays only, and at most once a day per owner.
function ownerDailyEmails() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return;
  try {
    if (Number(Utilities.formatDate(new Date(), OWNER_TZ, 'u')) > 5) return;
    ownerSend_(false);
  } finally { lock.releaseLock(); }
}

function ownerTurnOff() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'ownerDailyEmails') ScriptApp.deleteTrigger(t); });
}

function ownerTurnOn() {
  ownerTurnOff();
  ScriptApp.newTrigger('ownerDailyEmails').timeBased().everyDays(1).atHour(9).nearMinute(0).inTimezone(OWNER_TZ).create();
}
