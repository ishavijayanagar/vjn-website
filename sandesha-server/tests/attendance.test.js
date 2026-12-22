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

  // Group adds are saved and carry on: skip people already in the group, pause when WhatsApp drops, resume when it is back.
  {
    clock = Date.parse('2026-12-21T10:00:00+05:30');
    let connected = true;
    const inside = ['9876543210'];
    const calls = [];
    let dropAfter = Infinity;
    const wa = {
      groupName: async () => 'Seva Group',
      members: async () => inside,
      addOne: async (jid, digits) => {
        if (calls.length >= dropAfter) { connected = false; return { result: 'failed', error: 'Session closed', threw: true }; }
        calls.push(digits);
        return { result: 'added' };
      },
    };
    const logged = [];
    const desk2 = createAttendance({
      db, ev, secret: 'test-secret', now, gap: async () => {},
      groups: () => (connected ? wa : null), waState: () => (connected ? 'connected' : 'disconnected'),
      activity: { recordEvent: (e) => { logged.push(e); return e; }, loadActivity: () => [
        { id: 'a1', at: new Date(clock).toISOString(), category: 'members', type: 'ok', title: 'Ours', actor: { role: 'attendance', name: 'Desk' }, meta: {} },
        { id: 'n1', at: new Date(clock).toISOString(), category: 'send', type: 'ok', title: 'Nurturing send', actor: { role: 'nurturing', name: 'Nur' }, meta: {} },
      ] },
      users: { verify: (t) => (roles[t] ? { id: t, username: t, displayName: t, role: roles[t] } : null) },
      readBody: async (req) => JSON.stringify(req.body || {}),
      jsonResponse: (res, status, body) => Object.assign(res, { status, body }),
    });
    const call2 = async (method, path, { token, body, query } = {}) => {
      const res = {};
      await desk2.handle({ method, body, headers: token ? { authorization: `Bearer ${token}` } : {} }, res, { pathname: `/attendance/${path}`, query: query || {} });
      return res;
    };
    for (const [name, phone] of [['Meena', '9123456780'], ['Latha', '9000000003'], ['Suresh', '9000000004']]) {
      const r = await call('POST', 'add', { token: 'team', body: { id: today.id, name, phone, area: 'MC Layout', ieCompletion: '2024-05', attended: 'yes' } }); assert.ok(r.body && r.body.rowId, JSON.stringify(r));
    }
    const rows = (await call2('GET', 'program', { token: 'team', query: { id: today.id } })).body.volunteers;
    const ids = (names) => rows.filter((v) => names.includes(v.name)).map((v) => v.rowId);

    // The activity page shows a team its own work only; the admin sees all.
    roles.boss = 'admin';
    assert.deepStrictEqual((await call2('GET', 'wa-activity', { token: 'team' })).body.items.map((i) => i.title), ['Ours']);
    assert.deepStrictEqual((await call2('GET', 'wa-activity', { token: 'boss' })).body.items.map((i) => i.title).sort(), ['Nurturing send', 'Ours']);

    // Ravi is already in the group: no add, no wait. Offline, a new job cannot even start.
    connected = false;
    assert.strictEqual((await call2('POST', 'group-add', { token: 'team', body: { id: today.id, groupJid: 'g@g.us', rowIds: ids(['Ravi', 'Meena']) } })).status, 503);
    connected = true;
    const first = (await call2('POST', 'group-add', { token: 'team', body: { id: today.id, groupJid: 'g@g.us', rowIds: ids(['Ravi', 'Meena']) } })).body;
    await desk2.runJobs(); await new Promise((r) => setTimeout(r, 60));
    const done = (await call2('GET', 'group-job', { token: 'team', query: { job: first.jobId } })).body;
    assert.strictEqual(done.status, 'done');
    assert.strictEqual(done.already, 1);
    assert.strictEqual(done.added, 1);
    assert.deepStrictEqual(calls, ['919123456780']); // Ravi was never sent to WhatsApp
    assert.ok(logged.some((e) => e.category === 'members'));

    // WhatsApp drops after the first person: the job waits, nobody is marked failed, then it finishes.
    calls.length = 0;
    dropAfter = 1;
    const second = (await call2('POST', 'group-add', { token: 'team', body: { id: today.id, groupJid: 'g@g.us', rowIds: ids(['Latha', 'Suresh']) } })).body;
    await desk2.runJobs(); await new Promise((r) => setTimeout(r, 60));
    let mid = (await call2('GET', 'group-job', { token: 'team', query: { job: second.jobId } })).body;
    assert.strictEqual(mid.status, 'waiting');
    assert.strictEqual(mid.added, 1);
    assert.strictEqual(mid.failed, 0);
    await desk2.runJobs(); await new Promise((r) => setTimeout(r, 60)); // still offline: nothing changes
    assert.strictEqual((await call2('GET', 'group-job', { token: 'team', query: { job: second.jobId } })).body.status, 'waiting');
    connected = true;
    dropAfter = Infinity;
    await desk2.runJobs(); await new Promise((r) => setTimeout(r, 60)); // too soon: it waits its minute
    assert.strictEqual((await call2('GET', 'group-job', { token: 'team', query: { job: second.jobId } })).body.status, 'waiting');
    clock += 61000;
    await desk2.runJobs(); await new Promise((r) => setTimeout(r, 60));
    mid = (await call2('GET', 'group-job', { token: 'team', query: { job: second.jobId } })).body;
    assert.strictEqual(mid.status, 'done');
    assert.strictEqual(mid.added, 2);
    assert.deepStrictEqual(calls, ['919000000003', '919000000004']);
    // A WhatsApp call that never answers does not freeze the jobs: the job waits a minute, then goes on.
    let hang = true;
    const slow = { groupName: async () => 'Seva Group', members: () => (hang ? new Promise(() => {}) : Promise.resolve([])), addOne: async (jid, d) => (d.endsWith('3') ? { result: 'failed', error: "The participant can be added by sending private invitation only (invite link failed: Cannot read properties of undefined (reading 'x'))" } : { result: 'added' }) };
    const evts = [];
    const desk3 = createAttendance({
      db, ev, secret: 'test-secret', now, gap: async () => {}, callTimeoutMs: 30,
      groups: () => slow, waState: () => 'connected', activity: { recordEvent: (e) => { evts.push({ id: `e${evts.length}`, at: new Date(clock).toISOString(), ...e }); return e; }, loadActivity: () => evts },
      users: { verify: (t) => (roles[t] ? { id: t, username: t, displayName: t, role: roles[t] } : null) },
      readBody: async (req) => JSON.stringify(req.body || {}),
      jsonResponse: (res, status, body) => Object.assign(res, { status, body }),
    });
    const call3 = async (method, path, { token, body, query } = {}) => {
      const res = {};
      await desk3.handle({ method, body, headers: token ? { authorization: `Bearer ${token}` } : {} }, res, { pathname: `/attendance/${path}`, query: query || {} });
      return res;
    };
    const hung = (await call3('POST', 'group-add', { token: 'team', body: { id: today.id, groupJid: 'g@g.us', rowIds: ids(['Meena']) } })).body;
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual((await call3('GET', 'group-job', { token: 'team', query: { job: hung.jobId } })).body.status, 'waiting');
    hang = false;
    clock += 61000;
    await desk3.runJobs(); await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual((await call3('GET', 'group-job', { token: 'team', query: { job: hung.jobId } })).body.status, 'done');
    // Each person who was not added says why, in plain words; the raw error is not repeated on the card.
    const why = (await call3('POST', 'group-add', { token: 'team', body: { id: today.id, groupJid: 'g@g.us', rowIds: ids(['Latha', 'Suresh']) } })).body;
    await desk3.runJobs(); await new Promise((r) => setTimeout(r, 80));
    const card = (await call3('GET', 'wa-activity', { token: 'team' })).body.items.find((i) => i.kind === 'group' && i.people.some((p) => p.phone === '9000000003'));
    const latha = card.people.find((p) => p.phone === '9000000003');
    assert.strictEqual(latha.reason, 'Their privacy settings need a join link, and the link could not be sent');
    assert.ok(/fetch|x/.test(latha.detail));
    assert.strictEqual(latha.manual, true); // a failure Sandesha cannot fix: the person adds them by hand
    assert.ok(!card.people.find((p) => p.phone === '9000000004').manual);
    assert.strictEqual(card.people.find((p) => p.phone === '9000000004').reason, '');
    assert.deepStrictEqual(card.errors, []);
    assert.ok(why.jobId);

    // The team adds Latha by hand and says so: she is marked, the card's numbers and the roster follow, and it cannot be done twice or by another team.
    roles.other = 'nurturing';
    assert.strictEqual((await call3('POST', 'group-manual', { token: 'other', body: { jobId: why.jobId, phones: ['9000000003'] } })).status, 403);
    assert.strictEqual((await call3('POST', 'group-manual', { token: 'team', body: { jobId: why.jobId, phones: ['9000000004'] } })).body.marked, 0); // Suresh was added: nothing to mark
    assert.strictEqual((await call3('POST', 'group-manual', { token: 'team', body: { jobId: why.jobId, phones: ['9000000003'] } })).body.marked, 1);
    assert.strictEqual((await call3('POST', 'group-manual', { token: 'team', body: { jobId: why.jobId, phones: ['9000000003'] } })).body.marked, 0);
    const done3 = (await call3('GET', 'wa-activity', { token: 'team' })).body.items.find((i) => i.jobId === why.jobId);
    const lathaNow = done3.people.find((p) => p.phone === '9000000003');
    assert.strictEqual(lathaNow.outcome, 'Added by hand');
    assert.ok(!lathaNow.bad && !lathaNow.manual);
    assert.strictEqual(done3.failed, 0);
    assert.strictEqual(done3.added, 2);
    assert.ok(/by hand/.test(done3.title));
    const latha2 = (await call2('GET', 'program', { token: 'team', query: { id: today.id } })).body.volunteers.find((v) => v.name === 'Latha');
    assert.ok(latha2.inGroup && /Added by hand/.test(latha2.groupNote));
    const after = (await call2('GET', 'program', { token: 'team', query: { id: today.id } })).body.volunteers;
    assert.ok(after.filter((v) => ['Meena', 'Latha', 'Suresh', 'Ravi'].includes(v.name)).every((v) => v.inGroup));
  }

  console.log('attendance.test.js: ok');
})().catch((err) => { console.error(err); process.exit(1); });
