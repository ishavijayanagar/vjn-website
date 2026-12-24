#!/usr/bin/env node
'use strict';
/**
 * Cache-busting for the attendance desk. Run before every push that changes attendance.js,
 * or attendance.css:   node scripts/bump-assets.js
 *
 * Phones keep old copies of a file until its "?v=" changes, and the service worker (sw.js)
 * only refreshes when sw.js itself changes. This sets each ?v= to a hash of the file's
 * content in attendance.html and in sw.js, and bumps the sw.js cache name when anything moved.
 */
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const root = path.join(__dirname, '..');
const ASSETS = ['attendance.js', 'attendance.css'];
const hash = (f) => crypto.createHash('sha1').update(fs.readFileSync(path.join(root, f))).digest('hex').slice(0, 8);

let changed = false;
for (const file of ['attendance.html', 'sw.js']) {
  const p = path.join(root, file);
  let s = fs.readFileSync(p, 'utf8');
  for (const a of ASSETS) {
    const re = new RegExp(`(${a.replace('.', '\\.')}\\?v=)[A-Za-z0-9]+`, 'g');
    const next = s.replace(re, `$1${hash(a)}`);
    if (next !== s) { s = next; changed = true; }
  }
  if (file === 'sw.js' && changed) s = s.replace(/(CACHE_NAME = "isha-vjn-v)(\d+)"/, (m, a, n) => `${a}${Number(n) + 1}"`);
  fs.writeFileSync(p, s);
}
console.log(changed ? 'Asset versions updated.' : 'Asset versions already current.');
