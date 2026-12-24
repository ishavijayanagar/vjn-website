'use strict';

/**
 * The attendance desk (attendance.html).
 *
 * Two kinds of caller:
 *   - the attendance team, signed in with a VJN login (role admin, nurturing or attendance)
 *   - a program coordinator holding a link for ONE program. No login. They can see
 *     names (numbers masked), mark attendance and add volunteers, nothing else.
 *
 *   GET  /attendance/status                anyone: is WhatsApp up
 *   GET  /attendance/programs              team
 *   GET  /attendance/program?id=           team | link
 *   POST /attendance/mark   { rowId, attended }                 team | link
 *   POST /attendance/add    { name, phone, area, remarks, attended }     team | link
 *   POST /attendance/details { rowId, area, ieCompletion }      team | link: fill in what is missing
 *   POST /attendance/event { title, date, timings? }            team: an event that is not in Programs
 *   POST /attendance/read   { text } or { base64, mimeType }    team | link: names from a list, nothing saved
 *   GET  /attendance/people?q=             team: search · link: a full 10-digit number only
 *   GET  /attendance/qr?url=               team | link
 *   POST /attendance/link   { id, stop? }  team
 *   GET  /attendance/groups                team
 *   POST /attendance/group-add { id, groupJid, rowIds }         team
 *   GET  /attendance/group-job?id=&job=    team
 *   GET  /attendance/push-key                                   team
 *   POST /attendance/subscribe { subscription }                 team
 *
 * Team: "Authorization: Bearer v1.…". Link: ?t=a1.… (or { t } in the body).
 */

const crypto = require('crypto');
const { parseText } = require('./vol-interests');
const { ieMonth, mobile } = require('./event-volunteers');

const TEAM_ROLES = ['admin', 'nurturing', 'attendance'];
const TZ_OFFSET_MS = 5.5 * 3600e3;
const DAY_MS = 86400e3;
const LINK_DAYS = 2;
const REGULAR_AFTER = 3;
const PHOTOS_PER_DAY = { team: 50, link: 10 };

const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
const mask = (v) => (v ? `••••••${last10(v).slice(-4)}` : '');
const fail = (status, message) => Object.assign(new Error(message), { status });

function createAttendance({
  db, ev, users, secret = '', readBody, jsonResponse, qr = null, push = null,
  groups = () => null, // the WhatsApp side, once it is connected
  activity = null, // the shared activity log (group adds, sends)
  gap = () => new Promise((r) => setTimeout(r, 75000 + Math.random() * 75000)), // random pause between real group adds
  callTimeoutMs = 45000, // one WhatsApp call may take this long; a hung one pauses the job instead of freezing it
  waState = () => 'disconnected',
  readPhoto = null, // AI reading of a photographed list → { rows }
  now = () => Date.now(), log = () => {},
  ticker = null, // the instance whose timers and group jobs run now; swapped by a hot reload once idle
  runJobsVia = null, // after a hot reload: the original instance keeps running the group jobs, this one only queues them
}) {
  const kvGet = db.prepare('SELECT value FROM app_setting WHERE key = ?');
  const kvPut = db.prepare('INSERT INTO app_setting (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value');
  const allVols = db.prepare("SELECT event_id, data FROM event_vols WHERE kind = 'volunteer'");

  const today = () => new Date(now() + TZ_OFFSET_MS).toISOString().slice(0, 10);
  const day = (s) => (String(s || '').match(/^\d{4}-\d{2}-\d{2}/) || [''])[0];
  const started = (p) => !p.open || (!!day(p.startdate) && day(p.startdate) <= today());

  function kvJson(key, fallback) {
    try {
      const row = kvGet.get(key);
      return row ? JSON.parse(row.value) : fallback;
    } catch {
      return fallback;
    }
  }

  /** Everyone who has ever been on a list: phone → latest name/area and programs attended. */
  function people() {
    const map = new Map();
    for (const r of allVols.all()) {
      const v = JSON.parse(r.data);
      const phone = last10(v.phone);
      if (!phone) continue;
      const p = map.get(phone) || { phone, name: '', area: '', ie: '', at: '', attended: new Set() };
      if (String(v.updated_at || '') >= p.at) {
        p.at = String(v.updated_at || '');
        p.name = v.volunteer_name || p.name;
        p.area = v.area_of_stay || p.area;
        p.ie = v.ie_completion || p.ie;
      }
      if (v.attended === 'yes') p.attended.add(r.event_id);
      map.set(phone, p);
    }
    return map;
  }

  const programs = () => [...ev.needs({ forDesk: true }).items, ...ev.customEvents()];

  function findProgram(id) {
    const p = programs().find((x) => x.id === String(id || ''));
    if (!p) throw fail(404, 'Program not found.');
    return p;
  }

  function summary(p) {
    const present = p.volunteers.filter((v) => v.attended === 'yes').length;
    const absent = p.volunteers.filter((v) => v.attended === 'no').length;
    const grouped = p.volunteers.filter((v) => v.attended === 'yes' && v.inGroup).length;
    return {
      id: p.id, custom: !!p.custom, title: p.title, startdate: day(p.startdate), enddate: day(p.enddate), timings: p.timings,
      slots: p.slots, open: p.open, needed: p.needed, total: p.volunteers.length, present, absent, grouped,
      canMark: started(p),
    };
  }

  function roster(p, team) {
    const known = people();
    const volunteers = p.volunteers.map((v) => {
      const past = known.get(last10(v.phone));
      const before = past ? [...past.attended].filter((id) => id !== p.id).length : 0;
      const out = {
        rowId: v.rowId, name: v.name, area: v.area, ie: v.ieCompletion, remarks: v.remarks, attended: v.attended, checkedIn: v.checkedIn === 'yes',
        tag: before === 0 ? 'First time' : before >= REGULAR_AFTER ? 'Regular' : '',
        phone: team ? last10(v.phone) : mask(v.phone),
      };
      if (team) Object.assign(out, { inGroup: v.inGroup, inviteSent: v.inviteSent, groupNote: v.groupNote || '' });
      return out;
    });
    return { ...summary(p), volunteers };
  }

  /* ── Coordinator links ─────────────────────────────────────────── */

  const hmac = (body) => crypto.createHmac('sha256', secret).update(body).digest('base64url');

  function makeLink(p) {
    if (!secret) throw fail(500, 'VJN_AUTH_SECRET is not set on the Sandesha server.');
    // Lasts 2 days past the program, and never less than 2 days from now.
    const end = day(p.enddate) || day(p.startdate);
    const afterEnd = end ? Date.parse(`${end}T23:59:59+05:30`) + LINK_DAYS * DAY_MS : 0;
    const exp = Math.max(now() + LINK_DAYS * DAY_MS, afterEnd || 0);
    const body = `a1.${Buffer.from(JSON.stringify({ e: p.id, iat: now(), exp })).toString('base64url')}`;
    return { token: `${body}.${hmac(body)}`, expiresAt: new Date(exp).toISOString() };
  }

  /** The program a link is for. */
  function openLink(token) {
    const parts = String(token || '').split('.');
    const bad = () => fail(401, 'This link has expired. Ask the attendance team for a new one.');
    if (!secret || parts.length !== 3 || parts[0] !== 'a1') throw bad();
    const want = Buffer.from(hmac(`a1.${parts[1]}`));
    const given = Buffer.from(parts[2]);
    if (want.length !== given.length || !crypto.timingSafeEqual(want, given)) throw bad();
    let claim;
    try { claim = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { throw bad(); }
    const stopped = Number(kvJson('att_link_stop', {})[claim.e] || 0);
    if (!(claim.exp > now()) || claim.iat <= stopped) throw bad();
    return claim.e;
  }

  function stopLinks(eventId) {
    const all = kvJson('att_link_stop', {});
    all[eventId] = now();
    kvPut.run('att_link_stop', JSON.stringify(all));
  }

  /* ── Marking ───────────────────────────────────────────────────── */

  function setAttended(p, rowId, attended) {
    if (!p.volunteers.some((v) => v.rowId === rowId)) throw fail(404, 'That person is no longer on this list.');
    if (!started(p)) throw fail(400, 'Attendance opens on the day of the program.');
    ev.updateVolunteer({ rowId, attended });
  }

  /** Adding someone already listed just marks them, so a resend does no harm. */
  function add(p, data, actor) {
    const phone = mobile(data.phone);
    if (!phone) throw fail(400, 'Enter a valid 10-digit mobile number.');
    const find = () => findProgram(p.id).volunteers.find((v) => last10(v.phone) === phone);
    let row = find();
    const existed = !!row;
    if (!row) {
      const past = people().get(phone);
      ev.addVolunteer(actor, {
        eventId: p.id, phone, addedBy: 'attendance',
        name: String(data.name || '').trim().slice(0, 80),
        area: String(data.area || '').trim().slice(0, 80) || (past ? past.area : ''),
        ieCompletion: data.ieCompletion || (past ? past.ie : ''),
        remarks: String(data.remarks || '').trim().slice(0, 200),
      });
      row = find();
    }
    const a = String(data.attended || '');
    if ((a === 'yes' || a === 'no') && started(p)) ev.updateVolunteer({ rowId: row.rowId, attended: a });
    return { success: true, rowId: row.rowId, existed };
  }

  /* ── Lists from a file or a photo ──────────────────────────────── */

  const photoCount = new Map();

  /** Rows to check on screen. Nothing is saved here. */
  async function readList(data, who) {
    let rows;
    if (data.base64) {
      if (!readPhoto) throw fail(503, 'Reading photos is not set up on the server.');
      const key = `${who.team ? who.actor.id : who.eventId}|${today()}`;
      const used = photoCount.get(key) || 0;
      if (used >= PHOTOS_PER_DAY[who.team ? 'team' : 'link']) throw fail(429, 'That is enough photos for today. Upload a file or type the names.');
      photoCount.set(key, used + 1);
      rows = (await readPhoto({ base64: data.base64, mimeType: data.mimeType })).rows;
    } else {
      rows = parseText(String(data.text || '').slice(0, 60000));
    }
    const out = rows.slice(0, 100).map((r) => {
      return {
        name: String(r.name || '').trim().slice(0, 80),
        area: String(r.area || '').trim().slice(0, 80),
        ie: ieMonth(r.ie_completion, now()),
        phone: mobile(r.whatsapp),
      };
    }).filter((r) => r.name || r.phone);
    if (!out.length) throw fail(422, 'No names were found. Use one person per line: name, number, area.');
    return { rows: out };
  }

  /* ── Group adds: saved, so they carry on after WhatsApp drops or Sandesha restarts ───────── */

  const jobPut = db.prepare(`INSERT INTO group_add_jobs (id, group_jid, status, created_at, updated_at, retry_at, actor, data) VALUES (@id, @group_jid, @status, @created_at, @updated_at, @retry_at, @actor, @data)
    ON CONFLICT (id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at, retry_at = excluded.retry_at, data = excluded.data`);
  const jobGet = db.prepare('SELECT * FROM group_add_jobs WHERE id = ?');
  const jobsOpen = db.prepare("SELECT * FROM group_add_jobs WHERE status IN ('queued', 'running', 'waiting') ORDER BY created_at");
  const parseJob = (r) => ({ ...r, actor: JSON.parse(r.actor), data: JSON.parse(r.data) });
  const saveJob = (j) => jobPut.run({ id: j.id, group_jid: j.group_jid, status: j.status, created_at: j.created_at, updated_at: now(), retry_at: j.retry_at || 0, actor: JSON.stringify(j.actor), data: JSON.stringify(j.data) });
  const jobView = (j) => {
    const r = Object.values(j.data.results);
    return {
      status: j.status, done: r.length, total: j.data.numbers.length, added: r.filter((x) => x === 'added').length, already: r.filter((x) => x === 'already').length,
      invited: r.filter((x) => x === 'invited').length, failed: r.filter((x) => x === 'failed').length, errors: Object.values(j.data.errors).slice(-5),
      retryAt: j.retry_at || 0,
    };
  };

  /** What happened to one person: shown on their row in the desk and copied to the Sheet. */
  function applyResult(j, digits, result) {
    const group = j.data.groupName ? ` ${j.data.groupName}` : '';
    for (const rowId of j.data.rows[digits] || []) {
      try {
        if (result === 'added' || result === 'already') ev.updateVolunteer({ rowId, inGroup: true, groupNote: `Added to${group}` });
        else if (result === 'invited') ev.updateVolunteer({ rowId, inviteSent: true, groupNote: 'Not added: join link sent instead' });
        else ev.updateVolunteer({ rowId, groupNote: `Not added: ${plainReason(j.data.errors[digits])}` });
      } catch (e) { log(`[attendance] group result: ${e.message}`); }
    }
  }

  function finishJob(j) {
    j.status = 'done';
    saveJob(j);
    if (!activity) return;
    const v = jobView(j);
    const bits = [`Added ${v.added} of ${v.total} to group`];
    if (v.already) bits.push(`${v.already} already in`);
    if (v.invited) bits.push(`${v.invited} sent a join link`);
    activity.recordEvent({
      category: 'members', type: v.failed ? 'warn' : 'ok', ok: !v.failed, title: bits.join(' · '), target: j.group_jid, count: v.added, via: 'api', actor: j.actor,
      meta: { jobId: j.id, group: j.data.groupName || j.group_jid, status: 'done', total: v.total, added: v.added, invited: v.invited, failed: v.failed, already: v.already, numbers: j.data.numbers, results: j.data.results, errors: Object.entries(j.data.errors).map(([n, m]) => `${n}: ${m}`) },
      push: true,
    });
  }

  let running = false;
  /** Works through the saved group adds, one person at a time. Stops quietly when WhatsApp is not connected and picks up again when it is. */
  /** A WhatsApp call that never answers must not freeze every group job until a restart. */
  function limited(promise, what) {
    let timer;
    const cut = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`WhatsApp did not answer (${what})`), { timedOut: true })), callTimeoutMs); });
    return Promise.race([promise, cut]).finally(() => clearTimeout(timer));
  }

  async function runJobs() {
    if (running) return;
    running = true;
    try {
      for (const row of jobsOpen.all()) {
        const j = parseJob(row);
        if (j.retry_at > now()) continue;
        let wa = groups();
        if (!wa) { if (j.status !== 'waiting') { j.status = 'waiting'; saveJob(j); } break; }
        j.status = 'running';
        j.retry_at = 0;
        try {
          if (!j.data.checked) {
            if (!j.data.groupName) j.data.groupName = await limited(wa.groupName(j.group_jid), 'group name').catch((e) => { if (e.timedOut) throw e; return ''; });
            // Anyone already in the group is settled at once, with no add and no wait.
            const inside = await limited(wa.members(j.group_jid), 'group members').catch((e) => { if (e.timedOut) throw e; return []; });
            for (const digits of j.data.numbers) {
              if (inside.includes(digits.slice(-10))) { j.data.results[digits] = 'already'; applyResult(j, digits, 'already'); }
            }
            j.data.checked = true;
            saveJob(j);
          }
          let streak = 0;
          let paused = false;
          for (const digits of j.data.numbers) {
            if (j.data.results[digits]) continue;
            wa = groups();
            if (!wa) { paused = true; break; }
            const out = await limited(wa.addOne(j.group_jid, digits), 'add').catch((e) => ({ result: 'failed', error: e.message, transient: true }));
            log(`[attendance] group job ${j.id}: ${digits.slice(-4).padStart(digits.length, '*')} ${out.result}${out.error ? ` (${out.error})` : ''}`);
            if (out.result === 'failed' && (out.transient || (out.threw && !groups()))) {
              // WhatsApp dropped or is reloading: not the person's fault. Wait a minute and try this person again.
              j.status = 'waiting';
              j.retry_at = now() + 60 * 1000;
              saveJob(j);
              paused = true;
              break;
            }
            j.data.results[digits] = out.result;
            if (out.error) j.data.errors[digits] = out.error;
            applyResult(j, digits, out.result);
            saveJob(j);
            streak = out.bare ? streak + 1 : 0;
            if (streak >= 2) {
              // WhatsApp is refusing adds outright: a short cooldown, then the rest carry on by themselves.
              j.status = 'waiting';
              j.retry_at = now() + 20 * 60 * 1000;
              j.data.errors.cooldown = 'WhatsApp is refusing adds for now. Carrying on in about 20 minutes.';
              saveJob(j);
              paused = true;
              break;
            }
            if (j.data.numbers.some((d) => !j.data.results[d]) && out.result !== 'already') await gap();
          }
          if (paused) { if (j.status !== 'waiting' || !j.retry_at) { j.status = 'waiting'; saveJob(j); } if (!groups()) break; continue; }
          delete j.data.errors.cooldown;
          finishJob(j);
        } catch (e) {
          log(`[attendance] group job ${j.id}: ${e.message}`);
          j.status = 'waiting';
          j.retry_at = now() + (e.timedOut ? 60 : 300) * 1000; // a slow WhatsApp is tried again soon
          saveJob(j);
        }
      }
    } finally {
      running = false;
    }
  }

  function addToGroup(actor, groupJid, picked) {
    const j = { id: String(now()) + Math.random().toString(36).slice(2, 6), group_jid: groupJid, status: 'queued', created_at: now(), retry_at: 0,
      actor: { role: actor.role, name: actor.displayName || actor.name || actor.username || '' }, data: { numbers: [], rows: {}, results: {}, errors: {}, checked: false, groupName: '' } };
    for (const v of picked) {
      const digits = `91${last10(v.phone)}`;
      if (!j.data.numbers.includes(digits)) j.data.numbers.push(digits);
      (j.data.rows[digits] = j.data.rows[digits] || []).push(v.rowId);
    }
    saveJob(j);
    (runJobsVia || runJobs)().catch((e) => log(`[attendance] group jobs: ${e.message}`));
    return j;
  }

  /* ── WhatsApp activity ─────────────────────────────────────────── */

  const WA_CATEGORIES = new Set(['members', 'send', 'schedule', 'group']);
  /** WhatsApp's own wording turned into one plain line a volunteer can act on. */
  function plainReason(msg) {
    const m = String(msg || '');
    const noLink = /invite link failed/i.test(m);
    if (/not on whatsapp|not registered/i.test(m)) return 'Not on WhatsApp';
    if (/private invitation only/i.test(m)) return noLink ? 'Their privacy settings need a join link, and the link could not be sent' : 'Their privacy settings need a join link';
    if (/rejected the add|rate limit/i.test(m)) return noLink ? 'WhatsApp refused the add, and the link could not be sent' : 'WhatsApp refused the add (it may be a limit)';
    if (/did not answer|timed out/i.test(m)) return 'WhatsApp did not answer';
    if (/getNumberId|Execution context|Session closed|Protocol error|Target closed|not connected/i.test(m)) return 'WhatsApp was reconnecting';
    return m.slice(0, 140) || 'No reason was recorded';
  }
  /** Anyone who failed for a reason other than "not on WhatsApp" has to be added by hand. */
  const needsHand = (msg) => !/not on whatsapp|not registered/i.test(String(msg || ''));
  /** Who a team marked as added by hand, per job: { <digits>: { at, by } }. Kept apart from the job so a running job cannot overwrite it. */
  const handKey = (jobId) => `att_hand_${jobId}`;
  const handMarks = (jobId) => (jobId ? kvJson(handKey(jobId), {}) : {});
  /** The group card's numbers and title, worked out again from what each person's outcome is now. */
  function tally(item, marks) {
    const n = (o) => item.people.filter((p) => p.outcome === o).length;
    const hand = n('Added by hand');
    item.added = n('Added') + hand;
    item.invited = n('Join link sent');
    item.failed = item.people.filter((p) => p.bad).length;
    if (hand) {
      const bits = [`Added ${item.added} of ${item.total} to group`];
      if (n('Already in')) bits.push(`${n('Already in')} already in`);
      if (item.invited) bits.push(`${item.invited} sent a join link`);
      bits.push(`${hand} by hand`);
      item.title = bits.join(' · ');
      if (!item.failed) { item.warn = false; item.ok = true; }
    }
    return item;
  }
  const OUTCOME = { added: 'Added', already: 'Already in', invited: 'Join link sent', failed: 'Failed', sent: 'Sent', manual: 'Added by hand' };

  /** Recent WhatsApp work (group adds, messages, schedules) with who each person was and what happened to them. */
  function waActivity(role) {
    if (!activity) return { items: [] };
    // A team sees its own work; the admin sees everyone's.
    const mine = (actor) => role === 'admin' || (actor && actor.role === role);
    const known = people();
    const nameOf = (phone) => (known.get(last10(phone)) || {}).name || '';
    const waiting = jobsOpen.all().map(parseJob).filter((j) => mine(j.actor)).map((j) => {
      const v = jobView(j);
      const marks = handMarks(j.id);
      return tally({ id: j.id, jobId: j.id, at: new Date(j.created_at).toISOString(), kind: 'group', title: `Adding ${v.total} to ${j.data.groupName || 'a group'}`, detail: j.status === 'waiting' ? 'Waiting for WhatsApp. It carries on by itself.' : `${v.done} of ${v.total} done`,
        ok: true, warn: j.status === 'waiting', who: j.actor.name || j.actor.role, group: j.data.groupName || '', status: j.status === 'waiting' ? 'waiting for WhatsApp' : 'in progress', total: v.total,
        added: v.added, invited: v.invited, failed: v.failed, sent: 0, errors: Object.entries(j.data.errors).filter(([k]) => !/^\d+$/.test(k)).map(([, m]) => String(m)).slice(-3),
        people: j.data.numbers.map((n) => {
          const failed = j.data.results[n] === 'failed';
          if (failed && marks[n]) return { name: nameOf(n), phone: last10(n), outcome: OUTCOME.manual, bad: false, reason: marks[n].by ? `Marked by ${marks[n].by}` : '', manual: false, detail: '' };
          return { name: nameOf(n), phone: last10(n), outcome: OUTCOME[j.data.results[n]] || 'Waiting', bad: failed,
            reason: failed ? plainReason(j.data.errors[n]) : '', manual: failed && needsHand(j.data.errors[n]), detail: failed ? String(j.data.errors[n] || '') : '' };
        }) });
    });
    const items = waiting.concat(activity.loadActivity({ limit: 400 }).filter((e) => WA_CATEGORIES.has(e.category) && mine(e.actor)).slice(0, 120).map((e) => {
      const m = e.meta || {};
      let list = [];
      let rest = (m.errors || []).map(String);
      if (e.category === 'members' && m.results) {
        // "<number>: <what WhatsApp said>" belongs to that person, not to the card.
        const why = {};
        rest = rest.filter((x) => { const k = x.match(/^(\d{8,15}): ([\s\S]*)$/); if (k) { why[k[1]] = k[2]; return false; } return true; });
        const marks = handMarks(m.jobId);
        list = Object.entries(m.results).map(([num, outcome]) => {
          if (outcome === 'failed' && marks[num]) return { name: nameOf(num), phone: last10(num), outcome: OUTCOME.manual, bad: false, reason: marks[num].by ? `Marked by ${marks[num].by}` : '', manual: false, detail: '' };
          return { name: nameOf(num), phone: last10(num), outcome: OUTCOME[outcome] || String(outcome), bad: outcome === 'failed',
            reason: outcome === 'failed' ? plainReason(why[num]) : '', manual: outcome === 'failed' && needsHand(why[num]), detail: outcome === 'failed' ? String(why[num] || '') : '' };
        });
      } else if (Array.isArray(m.results)) {
        list = m.results.slice(0, 200).map((r) => ({ name: r.name || nameOf(r.number), phone: last10(r.number), outcome: r.ok ? 'Sent' : (r.error || 'Failed'), bad: !r.ok }));
      }
      const item = {
        id: e.id, jobId: m.jobId || '', at: e.at, kind: e.category === 'members' ? 'group' : e.category === 'send' ? 'message' : 'other',
        title: e.title, detail: e.detail || '', ok: e.ok !== false && e.type !== 'err', warn: e.type === 'warn',
        who: e.actor ? e.actor.name || e.actor.role : '', group: m.group || '', status: m.status || '', total: m.total || 0,
        added: m.added || 0, invited: m.invited || 0, failed: m.failed || 0, sent: m.sent || 0,
        errors: rest.slice(-5), people: list,
      };
      return item.kind === 'group' && item.jobId && item.people.length ? tally(item) : item;
    }));
    return { items };
  }

  /* ── Reminders ─────────────────────────────────────────────────── */

  /** One notification a day, between 9am and 9pm, for programs of the last week still not marked. */
  async function remind() {
    if (!push) return;
    const hour = new Date(now() + TZ_OFFSET_MS).getUTCHours();
    if (hour < 9 || hour >= 21) return;
    if (kvJson('att_reminded', '') === today()) return;
    const from = new Date(now() + TZ_OFFSET_MS - 7 * DAY_MS).toISOString().slice(0, 10);
    const due = programs().filter((p) => {
      const d = day(p.startdate);
      const last = day(p.enddate) || d;
      // The day itself is covered by the three event notices below.
      return d && d >= from && last < today() && (!p.volunteers.length || p.volunteers.some((v) => !v.attended));
    });
    if (!due.length) return;
    const out = await push.notify('attendance', {
      title: 'Attendance to be marked',
      body: due.length === 1 ? `"${due[0].title}" — mark who came` : `${due.length} programs are waiting: ${due.map((p) => p.title).join(', ')}`,
      url: 'attendance.html',
      tag: 'vjn-attendance-desk',
      kind: 'internal',
      urgency: 'high',
      ttl: 12 * 3600,
    });
    // Only counts as reminded once a phone received it.
    if (out && out.sent) kvPut.run('att_reminded', JSON.stringify(today()));
  }

  /* The three notices every event gets: the evening before, the morning of, and when it ends. */

  const minutesOf = (hm) => { const m = String(hm || '').match(/^(\d{1,2}):(\d{2})/); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

  /** Minute of the day (IST) the event's last slot ends. Falls back to the last time in the timings text, then 8pm. */
  function endMinute(p) {
    const slots = (p.slots || []).filter((s) => minutesOf(s.end) !== null);
    if (slots.length) return Math.max(...slots.map((s) => minutesOf(s.end)));
    const times = [...String(p.timings || '').matchAll(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)/gi)].map((m) => {
      let h = Number(m[1]) % 12;
      if (/pm/i.test(m[3])) h += 12;
      return h * 60 + Number(m[2] || 0);
    });
    return times.length ? Math.max(...times) : 20 * 60;
  }

  async function eventNotices() {
    if (!push) return;
    const ist = new Date(now() + TZ_OFFSET_MS);
    const minute = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    const tomorrow = new Date(now() + TZ_OFFSET_MS + DAY_MS).toISOString().slice(0, 10);
    for (const p of programs()) {
      const first = day(p.startdate);
      if (!first) continue;
      const last = day(p.enddate) || first;
      const end = endMinute(p);
      const when = p.timings ? ` · ${String(p.timings).split('\n')[0]}` : '';
      const notices = [];
      if (first === tomorrow && minute >= 18 * 60) notices.push(['eve', `Tomorrow: ${p.title}`, `Event is tomorrow${when}. Be ready to mark attendance.`]);
      if (first === today() && minute >= 6 * 60 && minute < end) notices.push(['morning', `Today: ${p.title}`, `Event is today${when}. Attendance opens now.`]);
      if (last === today() && minute >= end && minute < end + 8 * 60) notices.push(['end', `Event over: ${p.title}`, 'Mark who came and send the summary.']);
      for (const [kind, title, body] of notices) {
        const key = `att_n_${p.id}_${first}_${kind}`;
        if (kvJson(key, false)) continue;
        const out = await push.notify('attendance', {
          title, body, url: `attendance.html?event=${encodeURIComponent(p.id)}`, tag: `vjn-attendance-${kind}-${p.id}`, kind: 'internal', urgency: 'high', ttl: 6 * 3600,
        });
        // Only counts as sent once a phone received it; otherwise the next tick tries again.
        if (out && out.sent) kvPut.run(key, JSON.stringify(true));
      }
    }
  }

  function start(everyMs = 5 * 60 * 1000) {
    const cur = () => (ticker ? ticker() : { runJobs, remind, eventNotices });
    const tick = () => {
      cur().eventNotices().catch((e) => log(`[attendance] event notices: ${e.message}`));
      cur().remind().catch((e) => log(`[attendance] reminder: ${e.message}`));
    };
    const timer = setInterval(tick, everyMs);
    if (timer.unref) timer.unref();
    // Saved group adds: carry on after a restart, and as soon as WhatsApp is back.
    const jobs = setInterval(() => { cur().runJobs().catch((e) => log(`[attendance] group jobs: ${e.message}`)); }, 20000);
    if (jobs.unref) jobs.unref();
    cur().runJobs().catch((e) => log(`[attendance] group jobs: ${e.message}`));
  }

  /* ── HTTP ──────────────────────────────────────────────────────── */

  function caller(req, token) {
    if (token) return { team: false, eventId: openLink(token), actor: { username: 'coordinator' } };
    const match = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    const session = match ? users.verify(match[1].trim()) : null;
    if (!session) throw fail(401, 'Please log in again.');
    if (!TEAM_ROLES.includes(session.role)) throw fail(403, 'You do not have access to this.');
    return { team: true, actor: session };
  }

  const teamOnly = (who) => { if (!who.team) throw fail(403, 'Only the attendance team can do this.'); };

  function whatsApp() {
    const wa = groups();
    if (!wa) throw fail(503, 'WhatsApp is still starting — try again in a moment.');
    return wa;
  }

  async function route(method, path, query, data, who) {
    const id = String(data.id || query.id || '');
    // A link only ever reaches its own program.
    const program = () => findProgram(who.team ? id : who.eventId);

    if (method === 'GET' && path === 'programs') {
      teamOnly(who);
      return { items: programs().map(summary) };
    }
    if (method === 'GET' && path === 'program') return roster(program(), who.team);
    if (method === 'POST' && path === 'mark') {
      const p = program();
      setAttended(p, String(data.rowId || ''), data.attended);
      return { success: true };
    }
    if (method === 'POST' && path === 'add') return add(program(), data, who.actor);
    if (method === 'POST' && path === 'details') {
      const p = program();
      if (!p.volunteers.some((v) => v.rowId === data.rowId)) throw fail(404, 'That person is no longer on this list.');
      const area = String(data.area || '').trim().slice(0, 80);
      if (!area) throw fail(400, 'Area of stay is required.');
      ev.updateVolunteer({ rowId: data.rowId, area, ieCompletion: data.ieCompletion });
      return { success: true };
    }
    if (method === 'POST' && path === 'delete-event') {
      teamOnly(who);
      const p = findProgram(id);
      if (!p.custom) throw fail(400, 'Only events made at the desk can be deleted.');
      try { return ev.deleteCustomEvent({ eventId: id }); } catch (e) { throw fail(400, e.message); }
    }
    if (method === 'POST' && path === 'event') {
      teamOnly(who);
      return ev.createEvent(who.actor, data);
    }
    if (method === 'POST' && path === 'read') return readList(data, who);
    if (method === 'GET' && path === 'people') {
      const q = String(query.q || '').trim().toLowerCase();
      const digits = q.replace(/\D/g, '');
      // A link holder must already know the whole number; no browsing the directory.
      const match = who.team
        ? (p) => q.length >= 3 && (p.name.toLowerCase().includes(q) || (digits.length >= 3 && p.phone.includes(digits)))
        : (p) => digits.length === 10 && p.phone === digits;
      return { items: [...people().values()].filter(match).slice(0, 8).map((p) => ({ name: p.name, phone: p.phone, area: p.area, ie: p.ie })) };
    }
    if (method === 'GET' && path === 'qr') {
      const target = String(query.url || '');
      if (!qr || !/^https?:\/\//.test(target) || target.length > 500) throw fail(400, 'Cannot make that QR code.');
      return { image: await qr.toDataURL(target, { width: 480, margin: 2 }) };
    }

    teamOnly(who);
    if (method === 'POST' && path === 'link') {
      const p = program();
      if (data.stop) {
        stopLinks(p.id);
        return { success: true };
      }
      return makeLink(p);
    }
    // Served here: the other push routes wait until WhatsApp has connected.
    if (method === 'GET' && path === 'push-key') {
      if (!push) throw fail(400, 'Notifications are not available.');
      return { key: push.getPublicKey() };
    }
    if (method === 'POST' && path === 'subscribe') {
      const sub = data.subscription;
      if (!push || !sub || !sub.endpoint) throw fail(400, 'Notifications are not available.');
      // Whoever turns reminders on here gets them, whatever their team.
      push.addSub(sub, { role: 'attendance', userId: who.actor.id });
      // Proof on the spot that this phone receives them.
      const out = await push.notify('attendance', {
        title: 'Reminders are on', body: 'You will be told when attendance is pending.',
        url: 'attendance.html', tag: 'vjn-attendance-on', kind: 'internal', urgency: 'high', ttl: 600,
      }, (s) => s.endpoint === sub.endpoint);
      return { success: true, delivered: !!(out && out.sent) };
    }
    if (method === 'GET' && path === 'groups') return { items: await whatsApp().list() };
    if (method === 'POST' && path === 'group-add') {
      const p = program();
      const ids = new Set(Array.isArray(data.rowIds) ? data.rowIds : []);
      const picked = p.volunteers.filter((v) => ids.has(v.rowId) && last10(v.phone).length === 10).slice(0, 50);
      if (!data.groupJid || !picked.length) throw fail(400, 'Choose a group and at least one person.');
      whatsApp(); // only while WhatsApp is connected; after that the job carries on by itself
      const job = addToGroup(who.actor, String(data.groupJid), picked);
      return { jobId: job.id, total: job.data.numbers.length };
    }
    if (method === 'POST' && path === 'group-manual') {
      // The team added these people to the group by hand, after Sandesha could not.
      const row = jobGet.get(String(data.jobId || ''));
      if (!row) throw fail(404, 'Job not found.');
      const j = parseJob(row);
      if (who.actor.role !== 'admin' && j.actor.role !== who.actor.role) throw fail(403, 'That group add belongs to another team.');
      const wanted = new Set((Array.isArray(data.phones) ? data.phones : []).map(last10));
      const marks = handMarks(j.id);
      const by = who.actor.displayName || who.actor.name || who.actor.username || '';
      const group = j.data.groupName ? ` to ${j.data.groupName}` : '';
      let marked = 0;
      for (const digits of j.data.numbers) {
        // Only people who failed in a way Sandesha cannot fix, and only once.
        if (!wanted.has(last10(digits)) || j.data.results[digits] !== 'failed' || marks[digits] || !needsHand(j.data.errors[digits])) continue;
        marks[digits] = { at: new Date(now()).toISOString(), by };
        marked++;
        for (const rowId of j.data.rows[digits] || []) {
          try { ev.updateVolunteer({ rowId, inGroup: true, groupNote: `Added by hand${group}` }); } catch (e) { log(`[attendance] group manual: ${e.message}`); }
        }
      }
      if (marked) { kvPut.run(handKey(j.id), JSON.stringify(marks)); log(`[attendance] group job ${j.id}: ${marked} marked added by hand by ${by}`); }
      return { success: true, marked };
    }
    if (method === 'GET' && path === 'wa-activity') return { state: waState(), team: who.actor.role, ...waActivity(who.actor.role) };
    if (method === 'GET' && path === 'group-members') {
      return { phones: await whatsApp().members(String(query.jid || '')) };
    }
    if (method === 'GET' && path === 'group-job') {
      const row = jobGet.get(String(query.job || ''));
      if (!row) throw fail(404, 'Job not found.');
      return jobView(parseJob(row));
    }
    throw fail(404, 'Not found');
  }

  async function handle(req, res, parsed) {
    const p = parsed.pathname;
    if (!p.startsWith('/attendance/')) return false;
    // No sign-in: the same "is it up" the public health check already tells.
    if (p === '/attendance/status' && req.method === 'GET') {
      const state = waState();
      jsonResponse(res, 200, { whatsapp: state === 'connected' ? 'online' : state === 'connecting' || state === 'starting' ? 'connecting' : 'offline' });
      return true;
    }
    try {
      let data = {};
      if (req.method === 'POST') {
        // Only a list or photo may be large.
        const max = p === '/attendance/read' ? undefined : 64 * 1024;
        try { data = JSON.parse((await readBody(req, max)) || '{}'); } catch (err) { throw err.status ? err : fail(400, 'Bad request.'); }
      }
      const query = parsed.query || {};
      const who = caller(req, data.t || query.t);
      jsonResponse(res, 200, await route(req.method, p.slice('/attendance/'.length), query, data, who));
    } catch (err) {
      jsonResponse(res, err.status || 400, { error: err.message });
    }
    return true;
  }

  /** True while a group add is open, so heavy WhatsApp reads (the contact sync) can wait. */
  const busy = () => jobsOpen.all().length > 0;

  return { handle, remind, eventNotices, runJobs, start, makeLink, openLink, busy, isRunning: () => running };
}

module.exports = { createAttendance, TEAM_ROLES };
