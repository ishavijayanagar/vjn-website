'use strict';

/**
 * Nurturing's event-volunteer pipeline (moved from the Sheet's EventVolunteers
 * tab). One table, `kind`: "need" is a program that asked for volunteers
 * (handled state, sign-up form); "volunteer" is one recruited person
 * (attendance, WhatsApp-group flags).
 */

const crypto = require('crypto');

const TZ_OFFSET_MS = 5.5 * 3600e3;

const yes = (raw) => ['yes', 'true', '1', 'y'].includes(String(raw || '').trim().toLowerCase());

/** Digits only when it looks like a dialable number (10–13, not a LID shape). */
function digits(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length < 10 || d.length > 13) return '';
  if (d.charAt(0) === '1' && d.length !== 11) return '';
  return d;
}

/** A 10-digit Indian mobile, with or without 0 or 91 in front; '' for anything else. */
function mobile(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : '';
}

function parseNeeded(raw) {
  const n = parseInt(String(raw || '').replace(/\D/g, ''), 10);
  return Number.isNaN(n) || n < 0 ? 0 : n;
}

function isOpenStatus(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return !s || s === 'open' || s === 'active';
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Inner Engineering completion as "May-2024", from "2024-05", "05/2024" or "May 2024". '' if unreadable or in the future. */
function ieMonth(raw, at = Date.now()) {
  const s = String(raw || '').trim().toLowerCase();
  let year = 0;
  let month = 0;
  let m;
  if ((m = s.match(/^(\d{4})[-/](\d{1,2})(?:[-/]\d{1,2})?$/))) [, year, month] = m.map(Number);
  else if ((m = s.match(/^(\d{1,2})[-/](\d{4})$/))) [, month, year] = m.map(Number);
  else if ((m = s.match(/^([a-z]{3,9})[\s\-/.,']*(\d{4})$/))) {
    month = MONTHS.findIndex((n) => n.toLowerCase() === m[1].slice(0, 3)) + 1;
    year = Number(m[2]);
  }
  const next = new Date(at + TZ_OFFSET_MS);
  const tooLate = year * 12 + month > next.getUTCFullYear() * 12 + next.getUTCMonth() + 1;
  if (!(month >= 1 && month <= 12) || year < 1990 || tooLate) return '';
  return `${MONTHS[month - 1]}-${year}`;
}

function createEventVolunteers({ db, listings, now = () => Date.now(), onChange = () => {} }) {
  const q = {
    all: db.prepare('SELECT row_id, kind, event_id, data FROM event_vols'),
    byId: db.prepare('SELECT row_id, kind, event_id, data FROM event_vols WHERE row_id = ?'),
    need: db.prepare("SELECT row_id, kind, event_id, data FROM event_vols WHERE kind = 'need' AND event_id = ?"),
    vols: db.prepare("SELECT row_id, kind, event_id, data FROM event_vols WHERE kind = 'volunteer' AND event_id = ?"),
    put: db.prepare('INSERT INTO event_vols (row_id, kind, event_id, data) VALUES (?, ?, ?, ?) ON CONFLICT (row_id) DO UPDATE SET kind = excluded.kind, event_id = excluded.event_id, data = excluded.data'),
    del: db.prepare('DELETE FROM event_vols WHERE row_id = ?'),
    counts: db.prepare("SELECT event_id, COUNT(*) AS n FROM event_vols WHERE kind = 'volunteer' GROUP BY event_id"),
  };

  const stamp = () => new Date(now() + TZ_OFFSET_MS).toISOString().slice(0, 19);
  const parse = (r) => ({ ...JSON.parse(r.data), row_id: r.row_id, kind: r.kind, event_id: r.event_id });

  /** A volunteer's row as the Sheet shows it: one tab per month of the event ("Dec 2026"). */
  function sheetRow(v) {
    const need = q.need.get(String(v.event_id));
    const needData = need ? JSON.parse(need.data) : {};
    const snap = snapshot(v.event_id);
    const date = (String((snap && snap.startdate) || needData.startdate || '').match(/^\d{4}-\d{2}-\d{2}/) || [''])[0]
      || String(v.updated_at || '').slice(0, 10);
    const att = String(v.attended || '').toLowerCase();
    return {
      month: date.slice(0, 7), 'event date': date, 'event name': (snap && snap.title) || needData.event_title || v.event_title || '',
      name: v.volunteer_name || '', phone: v.phone || '', area: v.area_of_stay || '', 'ie completion': v.ie_completion || '',
      attended: att === 'yes' ? 'Present' : att === 'no' ? 'Absent' : '', 'attendance time': v.attendance_at || '',
      remarks: v.volunteer_remarks || '', 'added by': v.added_by || '', source: v.source || '',
      'checked in': v.checked_in_at ? 'yes' : '', 'whatsapp group': v.group_note || (yes(v.in_wa_group) ? 'Added' : ''), updated: v.updated_at || '',
    };
  }

  function mirror(obj, op = 'upsert') {
    try { onChange('attendance', op, obj.row_id, sheetRow(obj)); } catch { /* the database is the record; the Sheet is a copy */ }
  }

  function write(obj) {
    const { row_id, kind, event_id, ...rest } = obj;
    q.put.run(row_id, kind, String(event_id || ''), JSON.stringify(rest));
    if (kind === 'volunteer') mirror(obj);
  }

  /** Queue every volunteer row for the Sheet (first time, or to repair it). */
  function resyncSheet() {
    let n = 0;
    for (const raw of q.all.all()) {
      if (raw.kind !== 'volunteer') continue;
      mirror(parse(raw));
      n++;
    }
    return n;
  }

  /** { eventId: number of volunteers added } for the Programs progress line. */
  function counts() {
    const map = {};
    for (const r of q.counts.all()) if (r.event_id) map[r.event_id] = r.n;
    return map;
  }

  function snapshot(eventId) {
    const { item } = listings.get('programs', String(eventId), { includeHidden: true });
    if (!item) return null;
    return {
      title: item.title || '',
      date: item.date || item.startdate || '',
      startdate: item.startdate || '',
      enddate: item.enddate || '',
      status: item.status || '',
      open: isOpenStatus(item.status),
      needed: parseNeeded(item.volunteers_needed),
      wantsVolunteers: yes(item.volunteering_available),
      requirements: item.volunteer_requirements || '',
    };
  }

  function view(r) {
    return {
      rowId: r.row_id,
      name: r.volunteer_name || '',
      phone: r.phone || '',
      remarks: r.volunteer_remarks || '',
      area: r.area_of_stay || '',
      ieCompletion: r.ie_completion || '',
      attended: String(r.attended || '').toLowerCase(),
      inGroup: yes(r.in_wa_group),
      groupNote: r.group_note || '',
      inviteSent: yes(r.invite_sent),
      attendanceAt: r.attendance_at || '',
      addedBy: r.added_by || '',
      source: r.source || '',
      checkedIn: r.checked_in_at ? 'yes' : 'no',
      checkedInAt: r.checked_in_at || '',
    };
  }

  function needFor(eventId) {
    const r = q.need.get(String(eventId));
    return r ? parse(r) : null;
  }

  function runsToday(p) {
    const today = stamp().slice(0, 10);
    const d = (x) => (String(x || '').match(/^\d{4}-\d{2}-\d{2}/) || [''])[0];
    const start = d(p.startdate || p.date);
    const end = d(p.enddate) || start;
    return !!start && start <= today && today <= end;
  }

  /** Every program that asked for volunteers, joined with Nurturing's tracking. */
  function needs(opts) {
    const programs = listings.list('programs', { includeHidden: true }).items;
    const needByEvent = {};
    const volsByEvent = {};
    for (const raw of q.all.all()) {
      const r = parse(raw);
      if (!r.event_id) continue;
      if (r.kind === 'need') needByEvent[r.event_id] = r;
      else if (r.kind === 'volunteer') (volsByEvent[r.event_id] = volsByEvent[r.event_id] || []).push(r);
    }
    const items = [];
    let unmet = 0;
    let awaitingAttendance = 0;
    for (const p of programs) {
      const id = String(p.id);
      const wants = yes(p.volunteering_available);
      // The attendance desk also lists programs that did not ask for volunteers when they run today or already have people on them.
      if (!wants && !(opts && opts.forDesk && (runsToday(p) || (volsByEvent[id] || []).length))) continue;
      const needed = parseNeeded(p.volunteers_needed);
      const need = needByEvent[id] || null;
      const vols = (volsByEvent[id] || []).map(view).sort((a, b) => a.name.localeCompare(b.name));
      const open = isOpenStatus(p.status);
      const handled = !!(need && yes(need.handled));
      const addedCount = vols.length;
      const allAttendanceDone = vols.length > 0 && vols.every((v) => v.attended === 'yes' || v.attended === 'no');
      if (wants && open && addedCount < needed) unmet++;
      if (wants && !open && handled && vols.some((v) => v.attended === '')) awaitingAttendance++;
      items.push({
        id, title: p.title || '', date: p.date || p.startdate || '', startdate: p.startdate || '',
        enddate: p.enddate || '', slots: p.slots || [], timings: p.timings || '', status: p.status || '', open, needed,
        requirements: p.volunteer_requirements || '', handled,
        handledRemarks: need ? need.handled_remarks || '' : '',
        handledBy: need ? need.handled_by || '' : '',
        handledAt: need ? need.handled_at || '' : '',
        formId: need ? need.volunteer_form_id || '' : '',
        formShortUrl: need ? need.volunteer_form_short_url || '' : '',
        formFields: need ? String(need.volunteer_form_fields || '').split(',').filter(Boolean) : [],
        formTemplateId: need ? need.volunteer_form_template || '' : '',
        volunteers: vols, addedCount, allAttendanceDone,
      });
    }
    items.sort((a, b) => {
      const ra = a.open ? (a.addedCount < a.needed ? 0 : 1) : 2;
      const rb = b.open ? (b.addedCount < b.needed ? 0 : 1) : 2;
      if (ra !== rb) return ra - rb;
      return String(a.startdate || '').localeCompare(String(b.startdate || ''));
    });
    return { items, counts: { unmet, awaitingAttendance } };
  }

  /** Events the attendance team made themselves (not in the Programs list). Shaped like needs().items. */
  function customEvents() {
    const items = [];
    const vols = {};
    for (const raw of q.all.all()) {
      const r = parse(raw);
      if (r.kind === 'volunteer' && r.event_id) (vols[r.event_id] = vols[r.event_id] || []).push(r);
    }
    for (const raw of q.all.all()) {
      const r = parse(raw);
      if (r.kind !== 'need' || r.custom !== 'yes') continue;
      const list = (vols[r.event_id] || []).map(view).sort((a, b) => a.name.localeCompare(b.name));
      items.push({
        id: r.event_id, title: r.event_title || '', date: r.startdate || '', startdate: r.startdate || '', enddate: r.startdate || '',
        slots: [], timings: r.timings || '', status: '', open: false, needed: 0, handled: true, custom: true,
        volunteers: list, addedCount: list.length,
      });
    }
    return items;
  }

  /** An event that is not in the programs list, so activities that were never announced can still take attendance. */
  function createEvent(actor, data) {
    const title = String((data && data.title) || '').trim().slice(0, 120);
    const startdate = String((data && data.date) || '').trim();
    if (!title) throw new Error('Event name is required.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startdate)) throw new Error('Choose the date of the event.');
    const t = stamp();
    const eventId = `custom-${crypto.randomUUID()}`;
    write({
      row_id: crypto.randomUUID(), kind: 'need', event_id: eventId, custom: 'yes', event_title: title, event_date: startdate,
      startdate, timings: String((data && data.timings) || '').trim().slice(0, 60), needed: '0', handled: 'yes',
      handled_at: t, handled_by: (actor && actor.username) || '', created_by: (actor && actor.username) || '', updated_at: t,
    });
    return { success: true, id: eventId };
  }

  /** A desk-made event can be removed only while nobody is on it. */
  function deleteCustomEvent(data) {
    const eventId = String((data && data.eventId) || '');
    const need = needFor(eventId);
    if (!need || need.custom !== 'yes') throw new Error('Only events made at the desk can be deleted.');
    if (q.vols.all(eventId).length) throw new Error('This event has volunteers on it, so it cannot be deleted.');
    q.del.run(need.row_id);
    return { success: true };
  }

  function saveNeed(actor, data) {
    const eventId = String((data && data.eventId) || '').trim();
    if (!eventId) throw new Error('eventId required.');
    const snap = snapshot(eventId);
    if (!snap) throw new Error('Program not found.');
    const need = needFor(eventId) || { row_id: crypto.randomUUID(), kind: 'need', event_id: eventId };
    const t = stamp();
    const handled = yes(data.handled);
    need.event_title = snap.title;
    need.event_date = snap.date;
    need.needed = String(snap.needed);
    need.handled = handled ? 'yes' : 'no';
    need.handled_remarks = data.remarks === undefined || data.remarks === null ? '' : String(data.remarks);
    if (handled) {
      if (!need.handled_at) need.handled_at = t;
      need.handled_by = (actor && actor.username) || need.handled_by || '';
    } else {
      need.handled_at = '';
      need.handled_by = '';
      need.reminded_at = '';
    }
    need.updated_at = t;
    write(need);
    return { success: true };
  }

  function addVolunteer(actor, data) {
    const eventId = String((data && data.eventId) || '').trim();
    const name = String((data && data.name) || '').trim();
    const phone = digits(data && data.phone);
    const area = String((data && data.area) || '').trim();
    const origin = String((data && data.addedBy) || '').toLowerCase();
    const fromForm = origin === 'google-form';
    const walkIn = origin === 'walk-in';
    // Where the row came from: a team member, the sign-up form, or someone who turned up and checked in.
    const atDesk = origin === 'attendance';
    const source = fromForm ? 'google-form' : walkIn ? 'walk-in' : atDesk ? 'attendance' : 'admin';
    if (!eventId) throw new Error('eventId required.');
    if (!name) throw new Error('Volunteer name required.');
    if (!phone || (!fromForm && !walkIn && !mobile(data.phone))) throw new Error('Enter a valid phone number: a 10-digit mobile starting with 6, 7, 8 or 9.');
    // Google Form answers and imported check-ins are taken as they come (turning them away
    // would lose people). Everyone added by hand needs all the details; so does the live
    // check-in form (see vjn-api.js).
    const ieRaw = String((data && data.ieCompletion) || '').trim();
    const ie = ieMonth(ieRaw, now());
    if (!fromForm && !walkIn && !area) throw new Error('Area of stay is required.');
    if (!fromForm && !walkIn && !ie) throw new Error('IE completion month and year are required.');

    const t = stamp();
    let need = needFor(eventId);
    // Programs (and anyone else) can add directly — confirm the need row quietly.
    if (!need || !yes(need.handled)) {
      const snap = snapshot(eventId);
      if (!snap) throw new Error('Program not found.');
      if (!need) need = { row_id: crypto.randomUUID(), kind: 'need', event_id: eventId };
      need.event_title = snap.title;
      need.event_date = snap.date;
      need.needed = String(snap.needed);
      need.handled = 'yes';
      need.handled_remarks = need.handled_remarks || '';
      if (!need.handled_at) need.handled_at = t;
      need.handled_by = (actor && actor.username) || need.handled_by || '';
      need.updated_at = t;
      write(need);
    }
    const dup = q.vols.all(eventId).some((r) => digits(parse(r).phone) === phone);
    if (dup) throw new Error("That number is already on this event's list.");
    write({
      row_id: crypto.randomUUID(), kind: 'volunteer', event_id: eventId, event_title: need.event_title || '',
      volunteer_name: name, phone, volunteer_remarks: String((data && data.remarks) || ''), area_of_stay: area,
      ie_completion: ie || ieRaw,
      added_by: fromForm ? 'google-form' : walkIn ? 'walk-in' : (actor && actor.username) || '', in_wa_group: 'no',
      invite_sent: 'no', source, checked_in: walkIn ? 'yes' : 'no', checked_in_at: walkIn ? ((data && data.at) || t) : '', updated_at: t,
      // Turning up and checking in by QR counts as attending.
      attended: walkIn ? 'yes' : '', attendance_at: walkIn ? ((data && data.at) || t) : '',
    });
    return { success: true };
  }

  /**
   * Someone checked in on the public page. If they are on that event's list, mark the check-in
   * on their row; if not, they are added as a walk-in. Never throws into the caller.
   */
  /** Daily Sadhana, Isha Life and Others are not listed events: each gets a desk event for today
   *  the first time someone checks in (Others is named by what the volunteer typed). */
  const GENERAL = { 'daily-sadhana': 'Daily Sadhana', 'isha-life': 'Isha Life' };
  function generalEvent(data) {
    const key = String(data.programId).slice('general:'.length);
    const other = key === 'others';
    const title = other ? String(data.otherName || '').replace(/\s+/g, ' ').trim().slice(0, 120) : GENERAL[key];
    if (!title) throw new Error(other ? 'Enter the purpose.' : 'Program not found.');
    const today = stamp().slice(0, 10);
    for (const raw of q.all.all()) {
      const r = parse(raw);
      if (r.kind === 'need' && r.custom === 'yes' && r.startdate === today && String(r.event_title || '').toLowerCase() === title.toLowerCase()) return r.event_id;
    }
    return createEvent(null, { title, date: today }).id;
  }

  function checkIn(data) {
    try {
      let eventId = String((data && data.programId) || '').trim();
      if (eventId.startsWith('general:')) eventId = generalEvent(data);
      const phone = digits(data && data.phone);
      if (!eventId || !phone) return { matched: false };
      const t = stamp();
      const at = data.at ? String(data.at).slice(0, 19) : t; // `at`: when it really happened (old check-ins being moved in)
      const row = q.vols.all(eventId).map(parse).find((v) => digits(v.phone) === phone);
      if (row) {
        if (!row.checked_in_at || row.attended !== 'yes') {
          if (!row.checked_in_at) { row.checked_in = 'yes'; row.checked_in_at = at; }
          // Self check-in marks them present (an earlier "absent" is corrected: they did turn up).
          if (row.attended !== 'yes') row.attendance_at = at;
          row.attended = 'yes';
          row.updated_at = t; write(row);
        }
        return { matched: true };
      }
      addVolunteer(null, { eventId, name: data.name, phone, area: data.area, ieCompletion: data.ieCompletion, addedBy: 'walk-in', at });
      return { matched: false, added: true };
    } catch (err) {
      return { matched: false, error: err.message };
    }
  }

  function volunteerRow(rowId) {
    const r = q.byId.get(String(rowId || ''));
    return r && r.kind === 'volunteer' ? parse(r) : null;
  }

  function updateVolunteer(data) {
    const row = volunteerRow(data && data.rowId);
    if (!row) throw new Error('Volunteer row not found.');
    const t = stamp();
    if (data.name !== undefined) {
      const nm = String(data.name || '').trim();
      if (nm) row.volunteer_name = nm;
    }
    if (data.phone !== undefined) {
      const p = digits(data.phone);
      if (!p) throw new Error('A valid phone number is required.');
      row.phone = p;
    }
    if (data.remarks !== undefined) row.volunteer_remarks = String(data.remarks || '');
    if (data.area !== undefined) row.area_of_stay = String(data.area || '').trim();
    if (data.ieCompletion !== undefined) {
      const ie = ieMonth(data.ieCompletion, now());
      if (!ie) throw new Error('IE completion month and year are required.');
      row.ie_completion = ie;
    }
    if (data.attended !== undefined) {
      const a = String(data.attended || '').toLowerCase();
      row.attended = a === 'yes' || a === 'no' ? a : '';
      row.attendance_at = row.attended ? t : '';
    }
    if (data.inGroup !== undefined) row.in_wa_group = yes(data.inGroup) ? 'yes' : 'no';
    if (data.groupNote !== undefined) row.group_note = String(data.groupNote || '').slice(0, 200);
    if (data.inviteSent !== undefined) row.invite_sent = yes(data.inviteSent) ? 'yes' : 'no';
    row.updated_at = t;
    write(row);
    return { success: true, volunteer: view(row) };
  }

  function deleteVolunteer(data) {
    const row = volunteerRow(data && data.rowId);
    if (!row) throw new Error('Volunteer row not found.');
    q.del.run(row.row_id);
    mirror(row, 'delete');
    return { success: true };
  }

  function markInGroup(data) {
    const ids = (data && data.rowIds) || [];
    const field = data && data.field === 'inviteSent' ? 'invite_sent' : 'in_wa_group';
    let updated = 0;
    db.transaction(() => {
      for (const id of ids) {
        const row = volunteerRow(id);
        if (!row) continue;
        row[field] = 'yes';
        row.updated_at = stamp();
        write(row);
        updated++;
      }
    })();
    return { success: true, updated };
  }

  /** Attendance reminder candidates: handled programs that have finished with unmarked volunteers. */
  function dueAttendanceReminders() {
    const out = [];
    for (const raw of q.all.all()) {
      const need = parse(raw);
      if (need.kind !== 'need' || !yes(need.handled)) continue;
      const vols = q.vols.all(need.event_id).map(parse);
      if (!vols.some((v) => String(v.attended || '') === '')) continue;
      const snap = snapshot(need.event_id);
      if (!snap || snap.open) continue;
      const last = Date.parse(need.reminded_at || '');
      if (!Number.isNaN(last) && now() - last < 20 * 3600e3) continue;
      out.push({ need, title: need.event_title || snap.title || 'An event' });
    }
    return out;
  }

  function markReminded(need) {
    need.reminded_at = stamp();
    need.updated_at = need.reminded_at;
    write(need);
  }

  /** Form details Apps Script hands back after creating or connecting a sign-up form. */
  function setForm(actor, needsIn) {
    let updated = 0;
    for (const n of Array.isArray(needsIn) ? needsIn : []) {
      const eventId = String((n && n.event_id) || '').trim();
      if (!eventId) continue;
      const snap = snapshot(eventId);
      const need = needFor(eventId) || { row_id: crypto.randomUUID(), kind: 'need', event_id: eventId };
      if (snap) {
        need.event_title = snap.title;
        need.event_date = snap.date;
        need.needed = String(snap.needed);
      }
      for (const k of ['volunteer_form_id', 'volunteer_form_short_url', 'volunteer_form_fields', 'volunteer_form_template']) {
        if (n[k] !== undefined) need[k] = String(n[k]);
      }
      need.updated_at = stamp();
      write(need);
      updated++;
    }
    return { success: true, updated };
  }

  /**
   * A row Apps Script wrote while this server was not told (a form response).
   * Takes the Sheet's version; the Sheet row is already right, so it is not
   * copied back. Returns the row id to acknowledge.
   */
  function adopt(data) {
    const rowId = String((data && data.row_id) || '').trim();
    if (!rowId) throw new Error('row_id required.');
    const { row_id, kind, event_id, ...rest } = data;
    const fields = {};
    for (const [k, v] of Object.entries(rest)) if (!k.startsWith('_')) fields[k] = v === undefined || v === null ? '' : String(v);
    q.put.run(rowId, String(kind || 'volunteer'), String(event_id || ''), JSON.stringify(fields));
    return rowId;
  }

  /**
   * Google Form responses sent straight from Apps Script. Each goes onto its event's list as a volunteer
   * (the same rules as adding one by hand); a number already on the list is skipped. Returns one result per row:
   * 'added', 'duplicate', or 'failed' (e.g. the program is not known here), which Apps Script then parks in its tab.
   */
  function receiveFormResponses(rows) {
    return (Array.isArray(rows) ? rows.slice(0, 200) : []).map((r) => {
      try {
        addVolunteer(null, {
          eventId: r && r.event_id, name: r && r.volunteer_name, phone: r && r.phone, area: r && r.area_of_stay,
          ieCompletion: r && r.ie_completion, remarks: r && r.volunteer_remarks, addedBy: 'google-form',
        });
        return 'added';
      } catch (err) {
        return /already on this event/.test(err.message) ? 'duplicate' : 'failed';
      }
    });
  }

  function importRows(rows) {
    let added = 0;
    db.transaction(() => {
      for (const r of rows || []) {
        if (!r.row_id || q.byId.get(String(r.row_id))) continue;
        const { row_id, kind, event_id, ...rest } = r;
        const data = {};
        for (const [k, v] of Object.entries(rest)) if (!k.startsWith('_')) data[k] = v === undefined || v === null ? '' : String(v);
        q.put.run(String(row_id), String(kind), String(event_id || ''), JSON.stringify(data));
        added++;
      }
    })();
    return added;
  }

  return {
    counts, snapshot, needs, customEvents, createEvent, deleteCustomEvent, needFor, saveNeed, addVolunteer, checkIn, updateVolunteer, deleteVolunteer, markInGroup,
    dueAttendanceReminders, markReminded, importRows, setForm, adopt, receiveFormResponses, write, digits, resyncSheet,
  };
}

module.exports = { createEventVolunteers, digits, ieMonth, mobile };
