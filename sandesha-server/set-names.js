'use strict';

/**
 * Set names as people type them: several at once ("vjn grps and bc"), saved nicknames and
 * small typos. A combined send is keyed "center_grps+bc_grps"; findSet() gives its groups once each.
 * A part may also be a single WhatsApp group, by its name: findAudience() includes those.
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

/** Group names keep their letters and numbers only: emoji and punctuation need not be typed. */
const plain = (v) => String(v).toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '');

let groupSource = () => [];
/** Where the group list comes from: () => [{ name, jid, type }]. */
const useGroups = (fn) => { groupSource = fn; };
const listGroups = () => (groupSource() || []).filter((g) => g?.name && g.jid && g.type !== 'community' && plain(g.name));

/**
 * Groups a typed name could mean: those called exactly that; with `partial`, else those
 * holding it, or all its words in any order. A trailing "grp" or "group" is not required.
 */
function groupsLike(name, partial) {
  const short = String(name).replace(/\s+(?:wa\s+|whatsapp\s+)?(?:grps?|groups?)\s*$/i, '');
  const all = listGroups();
  for (const n of [plain(name), plain(short)]) {
    const exact = all.filter((g) => plain(g.name) === n);
    if (exact.length) return exact;
  }
  const n = plain(short);
  if (!partial || n.length < 4) return [];
  const holds = all.filter((g) => plain(g.name).includes(n));
  if (holds.length) return holds;
  const words = short.split(/\s+/).map(plain).filter(Boolean);
  return all.filter((g) => words.every((w) => plain(g.name).includes(w)));
}

/** The one group meant, else null. */
function findGroup(name, partial) {
  const hit = groupsLike(name, partial);
  return hit.length === 1 ? hit[0] : null;
}

/** A group's part of a combined key. "+" joins parts, so a name cannot keep its own. */
const groupKey = (g) => g.name.toLowerCase().replace(/\s*\+\s*/g, ' ').trim();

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
  if (sure) return { key: sure };
  const exact = findGroup(n);
  if (exact) return { key: groupKey(exact) };
  const near = closest(n, keys);
  if (near) return { key: near, guessed: true };
  const part = findGroup(n, true);
  return part ? { key: groupKey(part), guessed: true } : { key: null };
}

/** One entry per name typed. A name holding "and" or "&" is tried whole before it is split. */
function readPart(text, keys, saved) {
  const part = text.replace(/^(?:and\s+)?(?:to\s+)?/i, '').trim();
  if (!part) return [];
  const whole = findGroup(part);
  if (whole) return [{ key: groupKey(whole) }];
  const pieces = part.split(/\s*(?:\+|&|\band\b)\s*/i).map((p) => p.replace(/^to\s+/i, '')).filter(Boolean);
  return pieces.map((p) => ({ ...matchOne(p, keys, saved), name: p }));
}

function readAll(hint, keys, saved) {
  const whole = findGroup(hint);
  return whole ? [{ key: groupKey(whole) }]
    : String(hint).split(/\s*[,\n]\s*/).flatMap((p) => readPart(p, keys, saved));
}

/** { key, guessed } for what was typed, or null if any part of it names no set or group. */
function readSetNames(hint, keys, saved = {}) {
  if (!hint || !keys) return null;
  const found = readAll(hint, keys, saved);
  if (!found.length || !found.every((f) => f.key)) return null;
  return { key: [...new Set(found.map((f) => f.key))].join('+'), guessed: found.some((f) => !!f.guessed) };
}

/** The names typed that matched nothing: [{ name, like: [group names it could mean] }]. */
function unreadNames(hint, keys, saved = {}) {
  if (!hint || !keys) return [];
  return readAll(hint, keys, saved).filter((f) => !f.key)
    .map((f) => ({ name: f.name, like: groupsLike(f.name, true).map((g) => g.name) }));
}

const matchSetNames = (hint, keys, saved) => readSetNames(hint, keys, saved)?.key || null;

function findSet(sets, key) {
  const k = String(key || '');
  const own = sets[k] || sets[k.toLowerCase()];
  if (own || !k.includes('+')) return own;
  const parts = k.toLowerCase().split('+').map((p) => sets[p]);
  return parts.every(Array.isArray) ? [...new Set(parts.flat())] : undefined;
}

/** As findSet, but a part that names no set may name one group. */
function findAudience(sets, key) {
  const own = findSet(sets, key);
  if (own) return own;
  const parts = String(key || '').toLowerCase().split('+').map((p) => {
    if (sets[p]) return sets[p];
    const group = findGroup(p);
    return group ? [group.jid] : null;
  });
  return parts.every(Array.isArray) ? [...new Set(parts.flat())] : undefined;
}

module.exports = { matchSetNames, readSetNames, findSet, findAudience, useGroups, unreadNames, loose };
