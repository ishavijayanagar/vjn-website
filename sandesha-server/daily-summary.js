'use strict';

/** Morning list of what goes out today, evening note of what went. Posted once a day each. */

const { IST_MS } = require('./planning-time');

const istDay = (date) => new Date(date.getTime() + IST_MS).toISOString().slice(0, 10);
const startOfDay = (now) => new Date(Date.parse(`${istDay(now)}T00:00:00+05:30`));
const clock = (iso) => new Date(iso).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
const short = (text) => {
  const t = String(text || '(media)').replace(/[*_~`]/g, '').replace(/\s+/g, ' ').trim() || '(media)';
  return t.length > 50 ? `${t.slice(0, 50)}…` : t;
};
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function morningSummary(schedules, now = new Date()) {
  const rows = (schedules || [])
    .filter((s) => istDay(new Date(s.runAt)) === istDay(now))
    .sort((a, b) => new Date(a.runAt) - new Date(b.runAt));
  if (!rows.length) return '🌅 *Today:* nothing is scheduled.';
  const lines = rows.map((s, i) => `${i + 1}. *${clock(s.runAt)}* → ${s.target}${s.failed ? ' ⚠️ failed' : ''}\n   "${short(s.message)}"`);
  return `🌅 *Scheduled for today* (${rows.length})\n\n${lines.join('\n')}`;
}

/** `events` are activity-log rows; each delivered group message is one "send" row. */
function eveningSummary(events, schedules, now = new Date()) {
  const today = (events || []).filter((e) => Date.parse(e.at) >= startOfDay(now).getTime());
  const posts = new Map();
  for (const e of today.filter((row) => row.category === 'send' && row.ok !== false)) {
    const key = e.meta?.message || e.corrId || e.id;
    const post = posts.get(key) || { message: e.meta?.message, groups: new Set(), at: e.at };
    post.groups.add(e.target);
    if (e.at < post.at) post.at = e.at;
    posts.set(key, post);
  }
  const list = [...posts.values()].sort((a, b) => a.at.localeCompare(b.at));
  const messages = list.reduce((n, p) => n + p.groups.size, 0);
  const failed = today.filter((e) => e.category === 'schedule' && e.type === 'err').length;
  const tomorrow = istDay(new Date(now.getTime() + 86400000));
  const next = (schedules || []).filter((s) => istDay(new Date(s.runAt)) === tomorrow).length;

  let text = list.length
    ? `🌙 *Sent today:* ${plural(list.length, 'post')}, ${plural(messages, 'message')}\n\n${list.slice(0, 10).map((p, i) => `${i + 1}. ${clock(p.at)} · ${plural(p.groups.size, 'chat')}\n   "${short(p.message)}"`).join('\n')}`
    : '🌙 *Today:* nothing was sent.';
  if (list.length > 10) text += `\n…and ${list.length - 10} more`;
  if (failed) text += `\n\n⚠️ Failed scheduled attempts: ${failed}`;
  text += `\n\nScheduled for tomorrow: ${next}`;
  return text;
}

/**
 * Call every minute. `store` keeps the day each summary last went out, so a restart does not
 * repeat one; a Pi that was off for over two hours past the time skips it.
 */
function createDailySummary({ times, post, store, loadSchedules, loadEvents }) {
  const build = {
    morning: (now) => morningSummary(loadSchedules(), now),
    evening: (now) => eveningSummary(loadEvents(startOfDay(now)), loadSchedules(), now),
  };
  async function tick(now = new Date()) {
    for (const kind of ['morning', 'evening']) {
      const m = String(times[kind] || '').match(/^(\d{1,2}):(\d{2})$/);
      if (!m) continue;
      const due = startOfDay(now).getTime() + (Number(m[1]) * 60 + Number(m[2])) * 60000;
      const late = now.getTime() - due;
      const done = store.load() || {};
      if (late < 0 || late > 2 * 3600000 || done[kind] === istDay(now)) continue;
      store.save({ ...done, [kind]: istDay(now) });
      // Not delivered: forget it went, so the next minute tries again.
      if (!await post(build[kind](now))) store.save({ ...store.load(), [kind]: done[kind] });
    }
  }
  return { tick, now: (now = new Date()) => `${build.morning(now)}\n\n${build.evening(now)}` };
}

module.exports = { createDailySummary, morningSummary, eveningSummary };
