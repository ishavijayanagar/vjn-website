'use strict';

/**
 * A test copy of the website, admin and attendance desk on this computer.
 *
 *   ./dev.sh test            http://127.0.0.1:8790
 *
 * Sample data kept in memory (gone when you stop it). No WhatsApp, no Pi, no
 * Google Sheet: the config.js it serves points only at itself.
 */

process.env.SANDESHA_PUSH_NO_PERSIST = '1';

const fs = require('fs');
const http = require('http');
const path = require('path');
const QRCode = require('qrcode');
const { openDb } = require('../db');
const { createListings } = require('../listings');
const { createContent } = require('../content');
const { createInquiries } = require('../inquiries');
const { createEventVolunteers } = require('../event-volunteers');
const { createVjnApi } = require('../vjn-api');
const { createVjnRoutes } = require('../vjn-routes');
const { createVjnUsers } = require('../vjn-users');
const { createAttendance } = require('../attendance');
const push = require('../push');
const activity = require('../activity');

const ROOT = path.join(__dirname, '..', '..');
const PORT = Number(process.env.PORT) || 8790;
const PASSWORD = 'test1234';
const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
};

async function main() {
  const db = openDb(':memory:');
  push.useDb(db, path.join(__dirname, 'no-such-file.json')); // never the real subscriptions

  let ev = null;
  const listings = createListings({ db, evCounts: () => (ev ? ev.counts() : {}), onChange: () => {} });
  ev = createEventVolunteers({ db, listings, onChange: () => {} });
  const users = createVjnUsers({ db, secret: 'sandbox-only' });
  for (const role of ['admin', 'attendance', 'nurturing', 'programs']) {
    await users.save({ id: 'sandbox' }, { role, password: PASSWORD, displayName: `Test ${role}` });
  }

  const day = (offset) => new Date(Date.now() + 5.5 * 3600e3 + offset * 86400e3).toISOString().slice(0, 10);
  const program = (title, offset) => listings.save('programs', '', {
    title, startdate: day(offset), status: 'Open', volunteering_available: 'yes', volunteers_needed: '4',
  });
  program('Guru Pooja (sample, today)', 0);
  program('Sathsang (sample, next week)', 7);
  program('Yoga Day (sample, last week)', -5);
  const listed = ev.needs().items.find((p) => p.title.startsWith('Guru'));
  for (const [name, phone, area, ieCompletion] of [['Ravi Kumar', '9876543210', 'Vijayanagar', '2023-03'], ['Meena', '9123456780', 'MC Layout', '2024-11'], ['Latha', '9000000003', 'MC Layout', '2024-05'], ['Anil', '9000000009', 'Vijayanagar', '2024-06'], ['Kavya', '9000000010', 'Vijayanagar', '2024-07'], ['Divya', '9000000017', 'Vijayanagar', '2024-08'], ['Mohan', '9000000027', 'MC Layout', '2024-09']]) {
    ev.addVolunteer({ username: 'sandbox' }, { eventId: listed.id, name, phone, area, ieCompletion });
  }

  // Sample WhatsApp activity (two teams, so the page's team filter can be seen) and a pretend WhatsApp for group adds.
  activity.useDb(db);
  const hoursAgo = (h) => Date.now() - h * 3600e3;
  const seed = (h, category, type, title, role, name, meta) => {
    const at = hoursAgo(h);
    const row = { at: new Date(at).toISOString(), type, category, title, detail: '', target: '', count: null, ok: type !== 'err', via: 'api', corrId: '', id: `s${at}${role}`, actor: { role, name }, meta };
    db.prepare('INSERT INTO activity_log (id, at, category, type, corr_id, data) VALUES (?, ?, ?, ?, ?, ?)').run(row.id, at, category, type, '', JSON.stringify(row));
  };
  const res = (list) => Object.fromEntries(list);
  seed(2, 'members', 'warn', 'Added 3 of 5 to group · 1 already in · 1 sent a join link', 'attendance', 'Test attendance',
    { group: 'Seva Volunteers (sample)', status: 'done', total: 5, added: 3, invited: 1, failed: 1, already: 1, errors: ['919000000010: not on WhatsApp'],
      results: res([['919876543210', 'already'], ['919123456780', 'added'], ['919000000003', 'added'], ['919000000009', 'invited'], ['919000000010', 'failed']]) });
  seed(5, 'members', 'err', 'Added 0 of 4 to group', 'attendance', 'Test attendance',
    { group: 'Yoga Volunteers (sample)', status: 'done', total: 4, added: 0, invited: 0, failed: 4, errors: ["919876543210: Cannot read properties of null (reading 'getNumberId')", '919123456780: Execution context was destroyed'],
      results: res([['919876543210', 'failed'], ['919123456780', 'failed'], ['919000000003', 'failed'], ['919000000004', 'failed']]) });
  seed(26, 'send', 'ok', 'Messaged 12 of 12 people', 'nurturing', 'Test nurturing', { status: 'done', total: 12, sent: 12, failed: 0, results: [] });
  seed(30, 'schedule', 'err', 'Scheduled send to testing_grp failed', 'nurturing', 'Test nurturing', {});

  const fakeWa = {
    list: async () => [{ jid: 'seva@g.us', name: 'Seva Volunteers (sample)' }, { jid: 'yoga@g.us', name: 'Yoga Volunteers (sample)' }],
    members: async () => ['9876543210'],
    groupName: async (jid) => (jid === 'seva@g.us' ? 'Seva Volunteers (sample)' : 'Yoga Volunteers (sample)'),
    // The last digit decides: ...0 is not on WhatsApp, ...9 can only get a join link, ...7 fails in a way that needs adding by hand, anyone else is added.
    addOne: async (jid, digits) => {
      await new Promise((r) => setTimeout(r, 400));
      if (wa !== 'connected') return { result: 'failed', error: 'Execution context was destroyed', threw: true, transient: true };
      if (digits.endsWith('0')) return { result: 'failed', error: 'not on WhatsApp' };
      if (digits.endsWith('9')) return { result: 'invited' };
      if (digits.endsWith('7')) return { result: 'failed', error: 'The participant can be added by sending private invitation only (invite link failed: Cannot read properties of undefined)' };
      return { result: 'added' };
    },
  };

  const jsonResponse = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    let text = '';
    req.on('data', (c) => { text += c; });
    req.on('end', () => resolve(text));
    req.on('error', reject);
  });

  const api = createVjnApi({ listings, content: createContent({ db }), inquiries: createInquiries({ db }), ev });
  const routes = createVjnRoutes({ users, api, secret: 'sandbox-only', readBody, jsonResponse });
  let wa = 'connected'; // change it at /sandbox/wa?state=connecting (or disconnected)
  const desk = createAttendance({ db, ev, users, secret: 'sandbox-only', readBody, jsonResponse, qr: QRCode, push, log: console.log, waState: () => wa, activity, groups: () => (wa === 'connected' ? fakeWa : null), gap: () => new Promise((r) => setTimeout(r, 1500)),
    // No AI here: any photo "reads" as these two sample people.
    readPhoto: async () => ({ rows: [{ name: 'Sample Lakshmi', whatsapp: '9000000001', area: 'Sample area', ie_completion: 'May 2024' }, { name: 'Sample Arun', whatsapp: '9000000002', area: '', ie_completion: '' }] }),
  });

  // The live addresses are swapped out, so nothing here can reach real data.
  const config = () => fs.readFileSync(path.join(ROOT, 'config.js'), 'utf8')
    .replace(/^const APPS_SCRIPT_URL = .*$/m, 'const APPS_SCRIPT_URL = "";')
    .replace(/^const SANDESHA_API_URL = .*$/m, 'const SANDESHA_API_URL = location.origin;')
    .replace(/^\s*document\.write\(.*$/m, '');

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const parsed = { pathname: url.pathname, query: Object.fromEntries(url.searchParams) };
      if (parsed.pathname === '/sandbox/wa') {
        wa = parsed.query.state || 'connected';
        jsonResponse(res, 200, { state: wa });
        return;
      }
      if (await desk.handle(req, res, parsed)) return;
      if (await routes.handle(req, res, parsed)) return;

      let name = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
      if (name === 'config.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
        res.end(config());
        return;
      }
      const file = path.resolve(ROOT, name);
      const inside = file.startsWith(ROOT + path.sep);
      const hidden = /(^|\/)\.|^sandesha-server\/|^sandesha-vjn\/|^config\.local/.test(path.relative(ROOT, file));
      if (!inside || hidden || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        jsonResponse(res, 404, { error: 'Not found' });
        return;
      }
      // Never cached, so a saved file shows on the next reload.
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      fs.createReadStream(file).pipe(res);
    } catch (err) {
      jsonResponse(res, 500, { error: err.message });
    }
  });

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`\nTest copy running (sample data, no WhatsApp). Ctrl+C to stop.\n
  Attendance   http://127.0.0.1:${PORT}/attendance.html
  Admin        http://127.0.0.1:${PORT}/admin.html
  Password     ${PASSWORD}   (any team)\n`);
  });
}

main().catch((err) => { console.error(err); process.exit(1); });
