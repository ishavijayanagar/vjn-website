'use strict';

/**
 * Times as typed in the planning group, in India time: "6pm", "tomorrow evening",
 * "friday morning", "today 6pm and tomorrow 9am". Strict: any word it does not know gives null.
 */

const IST_MS = 330 * 60 * 1000;
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAY_PARTS = { morning: 9, noon: 12, afternoon: 14, evening: 18, night: 20 };

function readPart(text, now, inheritedDay) {
  let rest = text;
  const take = (re) => {
    const m = rest.match(re);
    if (m) rest = rest.replace(m[0], ' ');
    return m;
  };
  const dayWord = take(new RegExp(`\\b(today|tonight|tomorrow|${DAYS.join('|')})\\b`))?.[1] || null;
  const dayPart = take(/\b(morning|noon|afternoon|evening|night)\b/)?.[1] || (dayWord === 'tonight' ? 'night' : null);
  const clock = take(/\b(\d{1,2})(?:[.:](\d{2}))?\s*(am|pm)?(?![\w:.])/);
  if (rest.replace(/\b(at|on|this|the|in|by)\b/g, ' ').trim()) return null;
  if (!clock && !dayPart) return null;

  let hour = clock ? Number(clock[1]) : DAY_PARTS[dayPart];
  const minute = clock?.[2] ? Number(clock[2]) : 0;
  if (hour > 23 || minute > 59) return null;
  const half = clock?.[3] || (clock && dayPart && dayPart !== 'morning' && hour < 12 ? 'pm' : null);
  if (half === 'pm' && hour < 12) hour += 12;
  if (half === 'am' && hour === 12) hour = 0;

  const day = dayWord || inheritedDay;
  const ist = new Date(now.getTime() + IST_MS);
  let offset = 0;
  if (day === 'tomorrow') offset = 1;
  else if (DAYS.includes(day)) offset = (DAYS.indexOf(day) - ist.getUTCDay() + 7) % 7 || 7;
  const on = (add) => new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + add, hour, minute) - IST_MS);
  let at = on(offset);
  if (at <= now) {
    if (day) return null;
    at = on(1);
  }
  return { at, day, guessed: !clock };
}

/** { times: Date[] (soonest first), guessed: true if a clock time was assumed } or null. */
function parseTimes(input, now = new Date()) {
  const parts = String(input || '').toLowerCase().trim().split(/\s*(?:\band\b|,|&|\+)\s*/).filter(Boolean);
  if (!parts.length) return null;
  const read = [];
  for (const part of parts) {
    const r = readPart(part, now, read[read.length - 1]?.day);
    if (!r) return null;
    read.push(r);
  }
  const times = [...new Set(read.map((r) => r.at.getTime()))].sort((a, b) => a - b).map((t) => new Date(t));
  return { times, guessed: read.some((r) => r.guessed) };
}

const formatWhen = (date) => date.toLocaleString('en-IN', {
  timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
});

module.exports = { parseTimes, formatWhen, IST_MS };
