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
  for (const [name, phone, area, ieCompletion] of [['Ravi Kumar', '9876543210', 'Vijayanagar', '2023-03'], ['Meena', '9123456780', 'MC Layout', '2024-11']]) {
    ev.addVolunteer({ username: 'sandbox' }, { eventId: listed.id, name, phone, area, ieCompletion });
  }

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
  const desk = createAttendance({ db, ev, users, secret: 'sandbox-only', readBody, jsonResponse, qr: QRCode, push, log: console.log, waState: () => wa,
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
