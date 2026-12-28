'use strict';

/**
 * Set names as people type them, including several at once ("vjn grps and bc").
 * A combined send is keyed "center_grps+bc_grps"; findSet() gives its groups, each once.
 */

/** What the team calls a set, when that is not its saved name. */
const NICKNAMES = {
  vjn: 'center_grps', vjngrps: 'center_grps', vjngroups: 'center_grps',
  allgrps: 'center_grps', allgroups: 'center_grps', allthegrps: 'center_grps', allthegroups: 'center_grps',
};

const loose = (v) => String(v).toLowerCase().replace(/[\s_-]+/g, '');
const stem = (v) => loose(v).replace(/(grps?|groups?)$/, '');

function matchOne(name, keys) {
  const n = name.trim();
  if (/^\d+$/.test(n)) return keys[Number(n) - 1] || null;
  return keys.find((k) => loose(k) === loose(n))
    || keys.find((k) => k === NICKNAMES[loose(n)])
    || keys.find((k) => stem(k) && stem(k) === stem(n))
    || null;
}

/** The set key for what was typed, or null if any part of it names no set. */
function matchSetNames(hint, keys) {
  if (!hint || !keys?.length) return null;
  const parts = String(hint).split(/\s*(?:\+|&|,|\band\b)\s*/i)
    .map((p) => p.replace(/^to\s+/i, ''))
    .filter(Boolean);
  const found = parts.map((p) => matchOne(p, keys));
  return found.length && found.every(Boolean) ? [...new Set(found)].join('+') : null;
}

function findSet(sets, key) {
  const k = String(key || '');
  const own = sets[k] || sets[k.toLowerCase()];
  if (own || !k.includes('+')) return own;
  const parts = k.toLowerCase().split('+').map((p) => sets[p]);
  return parts.every(Array.isArray) ? [...new Set(parts.flat())] : undefined;
}

module.exports = { matchSetNames, findSet };
