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
  waState = () => 'disconnected',
  readPhoto = null, // AI reading of a photographed list → { rows }
  now = () => Date.now(), log = () => {},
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

  const programs = () => [...ev.needs().items, ...ev.customEvents()];

  function findProgram(id) {
    const p = programs().find((x) => x.id === String(id || ''));
    if (!p) throw fail(404, 'Program not found.');
    return p;
  }

  function summary(p) {
    const present = p.volunteers.filter((v) => v.attended === 'yes').length;
    const absent = p.volunteers.filter((v) => v.attended === 'no').length;
    return {
      id: p.id, title: p.title, startdate: day(p.startdate), enddate: day(p.enddate), timings: p.timings,
      slots: p.slots, open: p.open, needed: p.needed, total: p.volunteers.length, present, absent,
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
      if (team) Object.assign(out, { inGroup: v.inGroup, inviteSent: v.inviteSent });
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
    const tick = () => {
      eventNotices().catch((e) => log(`[attendance] event notices: ${e.message}`));
      remind().catch((e) => log(`[attendance] reminder: ${e.message}`));
    };
    const timer = setInterval(tick, everyMs);
    if (timer.unref) timer.unref();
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
      const jobId = whatsApp().add(String(data.groupJid), picked.map((v) => `91${last10(v.phone)}`), {
        role: who.actor.role, name: who.actor.displayName, username: who.actor.username,
      });
      return { jobId, total: picked.length };
    }
    if (method === 'GET' && path === 'group-job') {
      const job = whatsApp().job(String(query.job || ''));
      if (!job) throw fail(404, 'Job not found.');
      if (job.status === 'done') {
        const why = (digits) => {
          const line = (job.errors || []).find((e) => String(e).startsWith(`${digits}:`));
          return line ? String(line).slice(digits.length + 1).trim() : 'not reached';
        };
        const group = job.groupName ? ` ${job.groupName}` : '';
        for (const v of program().volunteers) {
          const digits = `91${last10(v.phone)}`;
          const result = job.results[digits];
          if (result === 'added' || result === 'already') ev.updateVolunteer({ rowId: v.rowId, inGroup: true, groupNote: `Added to${group}`.trim() });
          else if (result === 'invited') ev.updateVolunteer({ rowId: v.rowId, inviteSent: true, groupNote: 'Not added: join link sent instead' });
          else if (result === 'failed') ev.updateVolunteer({ rowId: v.rowId, groupNote: `Not added: ${why(digits)}` });
        }
      }
      return { status: job.status, done: job.done, total: job.total, added: job.added || 0, invited: job.invited || 0, errors: job.errors.slice(-5) };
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

  return { handle, remind, eventNotices, start, makeLink, openLink };
}

module.exports = { createAttendance, TEAM_ROLES };
