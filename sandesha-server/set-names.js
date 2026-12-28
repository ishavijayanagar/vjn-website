'use strict';

/**
 * Set names as people type them: several at once ("vjn grps and bc"), saved nicknames and
 * small typos. A combined send is keyed "center_grps+bc_grps"; findSet() gives its groups once each.
 */

/** What the team calls a set, when that is not its saved name. */
const NICKNAMES = {
  vjn: 'center_grps', vjngrps: 'center_grps', vjngroups: 'center_grps',
  allgrps: 'center_grps', allgroups: 'center_grps', allthegrps: 'center_grps', allthegroups: 'center_grps',
};

const loose = (v) => String(v).toLowerCase().replace(/[\s_-]+/g, '');
const stem = (v) => loose(v).replace(/(grps?|groups?|vols?|volunteers?)$/, '');

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

/** The one set a misspelling is closest to; nothing if two are equally close. */
function closest(name, keys) {
  const n = stem(name);
  if (n.length < 4) return null;
  const allowed = n.length >= 8 ? 2 : 1;
  const near = keys.map((k) => [distance(n, stem(k)), k]).filter(([d]) => d <= allowed).sort((a, b) => a[0] - b[0]);
  if (!near.length || (near[1] && near[1][0] === near[0][0])) return null;
  return near[0][1];
}

function matchOne(name, keys, saved) {
  const n = name.trim();
  if (/^\d+$/.test(n)) return { key: keys[Number(n) - 1] || null };
  const nick = saved[loose(n)] || NICKNAMES[loose(n)];
  const sure = keys.find((k) => loose(k) === loose(n))
    || keys.find((k) => k === nick)
    || keys.find((k) => stem(k) && stem(k) === stem(n));
  return sure ? { key: sure } : { key: closest(n, keys), guessed: true };
}

/** { key, guessed } for what was typed, or null if any part of it names no set. */
function readSetNames(hint, keys, saved = {}) {
  if (!hint || !keys?.length) return null;
  const parts = String(hint).split(/\s*(?:\+|&|,|\band\b)\s*/i)
    .map((p) => p.replace(/^to\s+/i, ''))
    .filter(Boolean);
  const found = parts.map((p) => matchOne(p, keys, saved));
  if (!found.length || !found.every((f) => f.key)) return null;
  return { key: [...new Set(found.map((f) => f.key))].join('+'), guessed: found.some((f) => !!f.guessed) };
}

const matchSetNames = (hint, keys, saved) => readSetNames(hint, keys, saved)?.key || null;

function findSet(sets, key) {
  const k = String(key || '');
  const own = sets[k] || sets[k.toLowerCase()];
  if (own || !k.includes('+')) return own;
  const parts = k.toLowerCase().split('+').map((p) => sets[p]);
  return parts.every(Array.isArray) ? [...new Set(parts.flat())] : undefined;
}

module.exports = { matchSetNames, readSetNames, findSet, loose };
