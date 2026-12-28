'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createPlanningSendWizard, parsePlanningCommand } = require('../planning-send');
const { parseTimes } = require('../planning-time');
const { readSetNames } = require('../set-names');
const { createDailySummary, morningSummary, eveningSummary } = require('../daily-summary');

const keys = ['center_grps', 'testing_grp', 'hatha_yoga_vols', 'bc_grps'];
const NOW = new Date('2026-12-29T10:00:00+05:30'); // a Tuesday
const iso = (s) => parseTimes(s, NOW)?.times.map((t) => t.toISOString());
const at = (s) => new Date(`${s}+05:30`).toISOString();

test('typed times', () => {
  assert.deepStrictEqual(iso('6pm'), [at('2026-12-29T18:00:00')]);
  assert.deepStrictEqual(iso('9am'), [at('2026-12-30T09:00:00')]);
  assert.deepStrictEqual(iso('tomorrow evening'), [at('2026-12-30T18:00:00')]);
  assert.deepStrictEqual(iso('friday morning'), [at('2027-01-01T09:00:00')]);
  assert.deepStrictEqual(iso('today 6pm and tomorrow 9am'), [at('2026-12-29T18:00:00'), at('2026-12-30T09:00:00')]);
  assert.deepStrictEqual(iso('tomorrow 9am and 6pm'), [at('2026-12-30T09:00:00'), at('2026-12-30T18:00:00')]);
  for (const bad of ['today 9am', 'friday', 'after class', 'march 30', 'bc grps']) assert.strictEqual(parseTimes(bad, NOW), null, bad);
});

test('typos and nicknames', () => {
  assert.deepStrictEqual(readSetNames('hata yoga', keys), { key: 'hatha_yoga_vols', guessed: true });
  assert.deepStrictEqual(readSetNames('senter grps', keys), { key: 'center_grps', guessed: true });
  assert.deepStrictEqual(readSetNames('seniors', keys, { seniors: 'bc_grps' }), { key: 'bc_grps', guessed: false });
  assert.strictEqual(readSetNames('xyz', keys), null);
});

test('commands with a day but no "at"', () => {
  const p = parsePlanningCommand('@sv send this tomorrow evening to bc grps');
  assert.deepStrictEqual([p.when, p.timeStr, p.setHint], ['schedule', 'tomorrow evening', 'bc grps']);
  const two = parsePlanningCommand('@sv send this to bc grps and tomorrow 9am');
  assert.strictEqual(two.setHint, 'bc grps');
});

let chats = 0;
function rig({ quietNow = false } = {}) {
  const chatId = `smart-${++chats}@g.us`;
  const replies = [];
  let saved = [];
  let sent = 0;
  let nicknames = {};
  const quiet = {
    // "now" is whatever the test says, so results do not depend on when it runs
    inQuietHours: (d = new Date()) => { if (Math.abs(d - Date.now()) < 5000) return quietNow; const h = new Date(d.getTime() + 19800000).getUTCHours(); return h >= 22 || h < 8; },
    quietHoursEndAt: () => new Date('2099-01-01T08:00:00+05:30'),
  };
  const wizard = createPlanningSendWizard({
    loadSets: () => ({ center_grps: ['1@g.us'], bc_grps: ['2@g.us'] }),
    botReply: async (_m, t) => { replies.push(t); },
    log: () => {},
    normalizePhoneDigits: (s) => String(s || '').replace(/\D/g, ''),
    getQuotedMessageSafe: async (m) => m.quoted || null,
    resolveQuotedTextBundle: async () => ({ text: 'Hello draft' }),
    sendQuotedToSet: async () => { sent++; },
    sendStoredDraftToSet: async () => { sent++; return true; },
    parseScheduleTime: () => null,
    validateScheduleTarget: async () => {},
    loadSchedules: () => saved.map((s) => ({ ...s })),
    saveSchedules: (rows) => { saved = rows; },
    nextLocalScheduleId: (rows) => rows.length + 1,
    formatTimeUntil: () => 'soon',
    MEDIA_DIR: '/tmp',
    getMyNumber: () => '919876543210@c.us',
    configuredOperator: '919876543210',
    mentionAliases: ['sv'],
    loadNicknames: () => nicknames,
    saveNicknames: (n) => { nicknames = n; },
    quiet,
    updateSchedule: (id, patch) => { const r = saved.find((s) => s.id === id); if (r) Object.assign(r, patch); return !!r; },
    summaryText: () => 'SUMMARY',
  });
  const say = (body, quoted) => wizard.handleIngress(
    { from: chatId, fromMe: true, body, author: '919876543210@c.us', quoted }, { id: { _serialized: chatId } },
  );
  return { say, last: () => replies[replies.length - 1], saved: () => saved, sent: () => sent };
}
const draft = { body: 'Hello draft' };

test('two times make two scheduled sends, after a yes', async () => {
  const r = rig();
  await r.say('@sv send this tomorrow 9am and 6pm to bc grps', draft);
  assert.match(r.last(), /\*yes\* to confirm/);
  assert.strictEqual(r.saved().length, 0);
  await r.say('yes');
  assert.strictEqual(r.saved().length, 2);
  assert.match(r.last(), /2 times/);
});

test('a misspelt set is confirmed, not sent', async () => {
  const r = rig();
  await r.say('@sv send this to senter grps now', draft);
  assert.match(r.last(), /center_grps.*\n?/);
  assert.match(r.last(), /\*yes\* to confirm/);
  assert.strictEqual(r.sent(), 0);
});

test('quiet hours: asked first, 1 waits till morning', async () => {
  const r = rig({ quietNow: true });
  await r.say('@sv send this to bc grps now', draft);
  assert.match(r.last(), /quiet hours/);
  assert.strictEqual(r.sent(), 0);
  await r.say('1');
  await r.say('yes');
  assert.strictEqual(r.saved()[0].runAt, '2099-01-01T02:30:00.000Z');
});

test('quiet hours: 2 sends now anyway', async () => {
  const r = rig({ quietNow: true });
  await r.say('@sv send this to bc grps now', draft);
  await r.say('2');
  assert.strictEqual(r.sent(), 0);
  await r.say('1'); // a number is not a yes
  assert.strictEqual(r.sent(), 0);
  await r.say('yes');
  assert.strictEqual(r.sent(), 1);
});

test('move a queued send, add a set to it, nicknames and summary', async () => {
  const r = rig();
  await r.say('@sv send this tomorrow 9am to bc grps', draft);
  await r.say('yes');
  assert.strictEqual(r.saved().length, 1, r.last());
  await r.say('@sv move 1 to tomorrow 6pm');
  assert.match(r.last(), /Move/);
  await r.say('1');
  assert.strictEqual(new Date(r.saved()[0].runAt).getUTCHours(), 12);
  await r.say('@sv add 1 to center grps');
  await r.say('yes');
  assert.strictEqual(r.saved()[0].target, 'bc_grps+center_grps');
  await r.say('@sv seniors means bc grps');
  assert.match(r.last(), /seniors/);
  await r.say('@sv send this to seniors tomorrow 9am', draft);
  await r.say('yes');
  assert.strictEqual(r.saved()[1].target, 'bc_grps');
  await r.say('@sv summary');
  assert.strictEqual(r.last(), 'SUMMARY');
});

test('summaries', async () => {
  const rows = [{ runAt: at('2026-12-29T18:00:00'), target: 'bc_grps', message: 'Hatha' }];
  assert.match(morningSummary(rows, NOW), /Scheduled for today\* \(1\)/);
  const send = (target) => ({ at: at('2026-12-29T09:00:00'), category: 'send', ok: true, target, meta: { message: 'Hatha' } });
  assert.match(eveningSummary([send('1@g.us'), send('2@g.us')], [], NOW), /1 post, 2 messages/);

  let state = {};
  const posted = [];
  let online = false;
  const daily = createDailySummary({
    times: { morning: '08:00', evening: '20:00' },
    post: async (t) => { posted.push(t); return online; },
    store: { load: () => state, save: (v) => { state = v; } },
    loadSchedules: () => rows,
    loadEvents: () => [],
  });
  await daily.tick(new Date('2026-12-29T08:00:30+05:30')); // offline: tried again
  online = true;
  await daily.tick(new Date('2026-12-29T08:01:30+05:30'));
  await daily.tick(new Date('2026-12-29T08:02:30+05:30')); // already sent
  await daily.tick(new Date('2026-12-29T23:30:00+05:30')); // evening too late: skipped
  assert.strictEqual(posted.length, 2);
});
