#!/usr/bin/env node
/** Queues every volunteer on every event for the Sheet again (one tab per month). Run once after deploying the Apps Script. */

const path = require('path');
const { openDb } = require('../db');
const { createMirror } = require('../mirror');
const { createEventVolunteers } = require('../event-volunteers');
const { createListings } = require('../listings');

const db = openDb(process.env.SANDESHA_DB_FILE || path.join(__dirname, '..', 'sandesha.db'));
const mirror = createMirror({ db, send: async () => {} });
const listings = createListings({ db, evCounts: () => ({}), onChange: () => {} });
const ev = createEventVolunteers({ db, listings, onChange: (tbl, op, key, row) => mirror.enqueue(tbl, op, key, row) });
console.log(`Queued ${ev.resyncSheet()} attendance rows. The running Sandesha copies them to the Sheet within about 30 seconds.`);
