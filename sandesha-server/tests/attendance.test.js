'use strict';

const assert = require('assert');
const { openDb } = require('../db');
const { createListings } = require('../listings');
const { createEventVolunteers, ieMonth } = require('../event-volunteers');
const { createAttendance } = require('../attendance');

(async () => {
  const db = openDb(':memory:');
  let clock = Date.parse('2026-12-21T10:00:00+05:30');
  const now = () => clock;
  let ev = null;
  const listings = createListings({ db, evCounts: () => (ev ? ev.counts() : {}), onChange: () => {}, now });
  ev = createEventVolunteers({ db, listings, onChange: () => {}, now });
  const sent = [];
  const roles = { team: 'attendance', other: 'promotions' };
  const desk = createAttendance({
    db, ev, secret: 'test-secret', now,
    users: { verify: (t) => (roles[t] ? { id: t, username: t, displayName: t, role: roles[t] } : null) },
    readBody: async (req) => JSON.stringify(req.body || {}),
    jsonResponse: (res, status, body) => Object.assign(res, { status, body }),
    push: { notify: async (audience, payload) => { sent.push({ audience, ...payload }); return { sent: 1 }; }, addSub: () => {} },
  });
  const call = async (method, path, { token, body, query } = {}) => {
    const res = {};
    await desk.handle({ method, body, headers: token ? { authorization: `Bearer ${token}` } : {} }, res, { pathname: `/attendance/${path}`, query: query || {} });
    return res;
  };
  const save = (title, startdate) => listings.save('programs', '', { title, startdate, status: 'Open', volunteering_available: 'yes', volunteers_needed: '3' });
  save('Today', '2026-12-21');
  save('Later', '2026-12-28');
  const list = (await call('GET', 'programs', { token: 'team' })).body.items;
  const today = list.find((p) => p.title === 'Today');
  const later = list.find((p) => p.title === 'Later');

  assert.strictEqual((await call('GET', 'programs')).status, 401);
  assert.strictEqual((await call('GET', 'programs', { token: 'other' })).status, 403);

  // A program with nobody on it: the coordinator adds someone, marked present.
  const t = (await call('POST', 'link', { token: 'team', body: { id: today.id } })).body.token;
  const add = { t, name: 'Ravi', phone: '9876543210', area: 'Vijayanagar', ieCompletion: '2024-05', attended: 'yes' };
  const first = (await call('POST', 'add', { body: add })).body;
  assert.ok(first.rowId && !first.existed);
  // Sent twice (offline retry): same person, no error.
  assert.strictEqual((await call('POST', 'add', { body: add })).body.existed, true);
  const view = (await call('GET', 'program', { query: { t } })).body;
  assert.strictEqual(view.volunteers.length, 1);
  assert.strictEqual(view.volunteers[0].attended, 'yes');
  assert.strictEqual(view.volunteers[0].phone, '••••••3210');
  assert.strictEqual((await call('GET', 'program', { token: 'team', query: { id: today.id } })).body.volunteers[0].phone, '9876543210');

  assert.strictEqual(view.volunteers[0].ie, 'May-2024');
  // All four details are required.
  for (const missing of ['name', 'phone', 'area', 'ieCompletion']) {
    const body = { ...add, phone: '9000000009', [missing]: '' };
    assert.strictEqual((await call('POST', 'add', { body })).status, 400, missing);
  }
  for (const phone of ['12345', '5876543210', '19876543210', '9876543210123']) {
    assert.strictEqual((await call('POST', 'add', { body: { ...add, phone } })).status, 400, phone);
  }
  assert.strictEqual(ieMonth('2099-01'), '');
  assert.strictEqual(ieMonth('05/2024'), 'May-2024');

  // The link reaches only its own program and no team actions.
  assert.strictEqual((await call('GET', 'program', { query: { t, id: later.id } })).body.id, today.id);
  assert.strictEqual((await call('GET', 'programs', { query: { t } })).status, 403);
  assert.strictEqual((await call('POST', 'link', { body: { t, id: later.id } })).status, 403);
  assert.strictEqual((await call('POST', 'group-add', { body: { t, id: today.id } })).status, 403);
  assert.strictEqual((await call('GET', 'program', { query: { t: `${t}x` } })).status, 401);
  assert.strictEqual((await call('GET', 'people', { query: { t, q: '98765' } })).body.items.length, 0);
  assert.strictEqual((await call('GET', 'people', { query: { t, q: '9876543210' } })).body.items[0].name, 'Ravi');
  assert.strictEqual((await call('GET', 'people', { token: 'team', query: { q: 'rav' } })).body.items.length, 1);

  // Before the day: may add, may not mark.
  const l = (await call('POST', 'link', { token: 'team', body: { id: later.id } })).body.token;
  const early = (await call('POST', 'add', { body: { t: l, name: 'Meena', phone: '9123456780', area: 'MC', ieCompletion: 'Jan 2023', attended: 'yes' } })).body;
  assert.strictEqual((await call('POST', 'mark', { body: { t: l, rowId: early.rowId, attended: 'yes' } })).status, 400);
  assert.strictEqual((await call('GET', 'program', { query: { t: l } })).body.volunteers[0].attended, '');
  // Cannot mark a row that belongs to another program.
  assert.strictEqual((await call('POST', 'mark', { body: { t, rowId: early.rowId, attended: 'no' } })).status, 404);

  // One reminder a day, only for programs that need it.
  save('Empty yesterday', '2026-12-20');
  await desk.remind();
  await desk.remind();
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].audience, 'attendance');
  assert.ok(sent[0].body.includes('Empty yesterday'));

  // Stopped and expired links.
  clock += 1000;
  await call('POST', 'link', { token: 'team', body: { id: today.id, stop: true } });
  assert.strictEqual((await call('GET', 'program', { query: { t } })).status, 401);
  clock += 20 * 86400e3;
  assert.strictEqual((await call('GET', 'program', { query: { t: l } })).status, 401);

  // The three notices for an event on 2026-12-22, 9:00-11:00: evening before, morning of, and when it ends.
  clock = Date.parse('2026-12-01T10:00:00+05:30');
  listings.save('programs', '', { title: 'Seva Day', startdate: '2026-12-22', starttime: '09:00', endtime: '11:00', status: 'Open', volunteering_available: 'yes', volunteers_needed: '3' });
  const notices = async (iso) => { sent.length = 0; clock = Date.parse(iso); await desk.eventNotices(); await desk.eventNotices(); return sent.filter((n) => /Seva Day/.test(n.title)).map((n) => n.title); };
  assert.deepStrictEqual(await notices('2026-12-21T17:00:00+05:30'), []);
  assert.deepStrictEqual(await notices('2026-12-21T18:30:00+05:30'), ['Tomorrow: Seva Day']);
  assert.deepStrictEqual(await notices('2026-12-22T05:00:00+05:30'), []);
  assert.deepStrictEqual(await notices('2026-12-22T07:00:00+05:30'), ['Today: Seva Day']);
  assert.deepStrictEqual(await notices('2026-12-22T10:30:00+05:30'), []);
  assert.deepStrictEqual(await notices('2026-12-22T11:05:00+05:30'), ['Event over: Seva Day']);

  console.log('attendance.test.js: ok');
})().catch((err) => { console.error(err); process.exit(1); });
