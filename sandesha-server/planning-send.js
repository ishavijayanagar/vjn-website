'use strict';

const path = require('path');
const fs = require('fs');
const { matchSetNames, readSetNames, findSet, loose } = require('./set-names');
const { parseTimes, formatWhen, IST_MS } = require('./planning-time');

const SESSION_TTL_MS = 15 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function msgSerializedId(msg) {
  if (!msg?.id) return null;
  if (typeof msg.id === 'string') return msg.id;
  return msg.id._serialized || msg.id.$1 || null;
}
const DEFAULT_MENTION_ALIASES = ['sandesha', 'sv'];

const sessions = new Map();

function sessionKey(chatId, operatorId) {
  return `${chatId}:${operatorId || ''}`;
}

function getSession(chatId, operatorId) {
  const key = sessionKey(chatId, operatorId);
  const s = sessions.get(key);
  if (!s) return null;
  if (Date.now() > s.expiresAt) {
    sessions.delete(key);
    return null;
  }
  return s;
}

function touchSession(chatId, operatorId, patch) {
  const key = sessionKey(chatId, operatorId);
  const existing = getSession(chatId, operatorId) || { chatId, operatorId };
  const next = {
    ...existing,
    ...patch,
    chatId,
    operatorId,
    expiresAt: Date.now() + SESSION_TTL_MS,
  };
  sessions.set(key, next);
  return next;
}

function clearSession(chatId, operatorId) {
  sessions.delete(sessionKey(chatId, operatorId));
}

/** Strip @mention tokens (display names or digits) from body. */
function stripMentionTokens(body) {
  return String(body || '')
    .replace(/@[^\s@]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isCancel(text) {
  const t = stripMentionTokens(text).trim().toLowerCase();
  if (/^cancel\s+\d+$/.test(t)) return false;
  return t === 'cancel' || t === 'abort' || t === 'stop';
}

/** @returns {{ action: 'list' } | { action: 'cancelSchedule', num: number } | null} */
function parsePlanningQueueCommand(body) {
  const t = stripMentionTokens(body).trim().toLowerCase();
  if (/^(queue|queued|list|schedules)$/.test(t)) return { action: 'list' };
  const m = t.match(/^cancel\s+(\d+)$/);
  if (m) return { action: 'cancelSchedule', num: parseInt(m[1], 10) };
  if (/^(summary|today)$/.test(t)) return { action: 'summary' };
  if (/^nicknames?$/.test(t)) return { action: 'nicknames' };
  let n = t.match(/^(?:move|shift|reschedule|change) (?:#?(\d+)|the (.+?) one) to (.+)$/);
  if (n) return { action: 'move', num: n[1] ? parseInt(n[1], 10) : null, at: n[2] || null, timeStr: n[3] };
  n = t.match(/^(?:also send|send|add) #?(\d+) (?:also )?to (.+?)(?: too| also| as well)?$/);
  if (n) return { action: 'addSet', num: parseInt(n[1], 10), setHint: n[2] };
  n = t.match(/^call (.+?) as (.+)$/);
  if (n) return { action: 'nickname', setHint: n[1], name: n[2] };
  n = t.match(/^(.+?) means (.+)$/);
  if (n) return { action: 'nickname', setHint: n[2], name: n[1] };
  n = t.match(/^forget (.+)$/);
  if (n) return { action: 'forget', name: n[1] };
  return null;
}

function listUpcomingSchedules(loadSchedules) {
  const now = Date.now();
  return (loadSchedules() || [])
    .filter((s) => new Date(s.runAt).getTime() > now - 120000)
    .sort((a, b) => new Date(a.runAt) - new Date(b.runAt));
}

function formatQueueMenu(rows) {
  if (!rows.length) {
    return '📋 *Queue is empty* — nothing scheduled in Sandesha.\n\n*cancel* — stop the current send wizard (if any)';
  }
  let text = `📋 *Queued sends* (${rows.length}):\n\n`;
  rows.forEach((s, i) => {
    const when = new Date(s.runAt).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'short',
    });
    const preview = String(s.message || '(media)').replace(/\s+/g, ' ').trim();
    const short = preview.length > 55 ? `${preview.slice(0, 55)}…` : preview;
    const setLabel = s.isSet ? `${s.target} (set)` : s.target;
    text += `${i + 1}. "${short}"\n   → *${setLabel}* · ${when}\n`;
  });
  text += '\n*cancel 1* … *cancel N* — remove from queue\n*cancel* — stop the current send wizard';
  return text;
}

/**
 * @returns {{ ok: boolean, command?: string, when?: 'now'|'schedule'|null, timeStr?: string, setHint?: string }}
 */
function parsePlanningCommand(body) {
  let remainder = stripMentionTokens(body).trim().replace(/[!.]+$/, '').trim();

  // "send", "send this", "send it", "send that (one)", optionally with "out".
  const THIS = '(?:\\s+(?:this|it|that)(?:\\s+one)?(?:\\s+out)?)?';

  const DAY_WORDS = '(?:today|tonight|tomorrow|(?:sun|mon|tues|wednes|thurs|fri|satur)day)';
  let setHint = null;
  // "@sv send to bc grps" needs no "this"; untagged "send to family" is another command.
  const tagged = remainder !== String(body || '').trim().replace(/[!.]+$/, '').trim();
  const mayIncludeSet = new RegExp(`\\bsend${THIS}\\s+(?:now|at\\b)`, 'i').test(remainder)
    || new RegExp(`\\bsend${THIS}\\s+(?:on\\s+)?${DAY_WORDS}\\b`, 'i').test(remainder)
    || new RegExp(`^send(?:\\s+(?:this|it|that)(?:\\s+one)?(?:\\s+out)?)${tagged ? '?' : ''}\\s+to\\s+`, 'i').test(remainder);
  if (mayIncludeSet) {
    const toMatch = remainder.match(
      // Set names may be typed with spaces: "to hatha yoga vols now".
      /\bto\s+([a-z0-9_-]+(?:(?:\s*[+&,]\s*|\s+)(?!(?:(?:and\s+)?(?:now|at|on|today|tonight|tomorrow|(?:sun|mon|tues|wednes|thurs|fri|satur)day|\d{1,2}(?:[.:]\d{2})?\s*(?:am|pm))\b))[a-z0-9_-]+)*)/i,
    );
    if (toMatch) {
      setHint = toMatch[1];
      remainder = remainder.replace(toMatch[0], ' ').replace(/\s+/g, ' ').trim();
    }
  }
  const rem = remainder.toLowerCase();

  if (new RegExp(`^send${THIS}\\s+now\\b`).test(rem)) {
    return { ok: true, command: 'send', when: 'now', setHint };
  }

  const atMatch = rem.match(new RegExp(`^send${THIS}\\s+at\\s+(.+)$`));
  if (atMatch) {
    return { ok: true, command: 'send', when: 'schedule', timeStr: atMatch[1].trim(), setHint };
  }

  const dayMatch = rem.match(new RegExp(`^send${THIS}\\s+(?:on\\s+)?(${DAY_WORDS}\\b.*)$`));
  if (dayMatch && parseTimes(dayMatch[1])) {
    return { ok: true, command: 'send', when: 'schedule', timeStr: dayMatch[1].trim(), setHint };
  }

  if (new RegExp(`^send${THIS}$`).test(rem) || /^send\s+(?:this|it|that)\b/.test(rem)) {
    return { ok: true, command: 'send', when: null, setHint };
  }

  return { ok: false };
}

function normalizeAliases(aliases) {
  const list = Array.isArray(aliases) && aliases.length ? aliases : DEFAULT_MENTION_ALIASES;
  return list.map((a) => String(a).replace(/^@/, '').toLowerCase()).filter(Boolean);
}

function jidMatchesMyNumber(jid, myNumber, normalizePhoneDigits) {
  if (!jid || !myNumber) return false;
  const norm = normalizePhoneDigits || ((d) => String(d).replace(/\D/g, ''));
  const fromJid = String(jid).replace(/@.*/, '').replace(/\D/g, '');
  const fromMe = String(myNumber).replace(/@.*/, '').replace(/\D/g, '');
  if (!fromJid || !fromMe) return false;
  return norm(fromJid) === norm(fromMe);
}

function isSandeshaMentioned(msg, myNumber, aliases, normalizePhoneDigits) {
  const body = String(msg?.body || '');
  const data = msg?._data || {};

  const mentionedIds = msg?.mentionedIds || data.mentionedIds || data.mentionedJidList || [];
  if (Array.isArray(mentionedIds) && mentionedIds.length && myNumber) {
    for (const id of mentionedIds) {
      const serialized = typeof id === 'string' ? id : id?._serialized || id?.user || '';
      if (jidMatchesMyNumber(serialized, myNumber, normalizePhoneDigits)) return true;
    }
  }

  const aliasList = normalizeAliases(aliases);
  for (const alias of aliasList) {
    const re = new RegExp(`@${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (re.test(body)) return true;
  }
  return false;
}

function extractAuthorJid(msg) {
  if (msg?.author) return msg.author;
  const p = msg?._data?.participant;
  if (!p) return null;
  if (typeof p === 'string') return p;
  return p._serialized || (p.user ? `${p.user}@c.us` : null);
}

function extractPhoneDigitsFromJid(jid, normalizePhoneDigits) {
  if (!jid || String(jid).includes('@g.us')) return null;
  const m = String(jid).match(/^(\d{10,15})@(c\.us|s\.whatsapp\.net|lid)$/);
  if (!m) {
    const bare = String(jid).replace(/@.*/, '').replace(/\D/g, '');
    if (bare.length >= 10 && bare.length <= 15) return normalizePhoneDigits(bare);
    return null;
  }
  return normalizePhoneDigits(m[1]);
}

/** Comma/semicolon/newline-separated phones → normalized unique list. */
function parsePlanningOperators(raw, normalizePhoneDigits) {
  const norm = normalizePhoneDigits || ((d) => String(d).replace(/\D/g, ''));
  const parts = String(raw || '')
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const p of parts) {
    const d = norm(p.replace(/\D/g, ''));
    if (d.length >= 10 && d.length <= 15 && !seen.has(d)) {
      seen.add(d);
      out.push(d);
    }
  }
  return out;
}

function normalizeOperatorAllowlist(configured, normalizePhoneDigits) {
  if (Array.isArray(configured)) {
    return parsePlanningOperators(configured.join(','), normalizePhoneDigits);
  }
  return parsePlanningOperators(configured, normalizePhoneDigits);
}

function resolveOperatorId(msg, configured, normalizePhoneDigits, getMyNumber) {
  const norm = normalizePhoneDigits || ((d) => String(d).replace(/\D/g, ''));
  const allowed = normalizeOperatorAllowlist(configured, norm);
  if (!allowed.length) return null;
  const allowedSet = new Set(allowed);

  if (msg.fromMe) {
    const my = getMyNumber ? getMyNumber() : null;
    if (my) {
      const myDigits = norm(String(my).replace(/@.*/, '').replace(/\D/g, ''));
      if (allowedSet.has(myDigits)) return myDigits;
    }
  }

  const authorJid = extractAuthorJid(msg);
  const authorDigits = authorJid ? extractPhoneDigitsFromJid(authorJid, norm) : null;
  if (authorDigits && allowedSet.has(authorDigits)) return authorDigits;

  return null;
}

function isAllowedPlanningOperator(msg, configured, normalizePhoneDigits, getMyNumber) {
  return !!resolveOperatorId(msg, configured, normalizePhoneDigits, getMyNumber);
}

function broadcastCount(members, planningGroupJid) {
  const planning = String(planningGroupJid || '').trim();
  const list = members || [];
  if (!planning) return list.length;
  return list.filter((j) => String(j || '').trim() && String(j).trim() !== planning).length;
}

function formatSetsMenu(sets, planningGroupJid) {
  const keys = Object.keys(sets || {});
  if (keys.length === 0) {
    return { text: 'No group sets defined. Add sets in the dashboard or groups.json first.', setKeys: [] };
  }
  let text = `${quip('set')}\n\n📋 *Pick a set to send to:*\n\n`;
  keys.forEach((k, i) => {
    const members = sets[k] || [];
    const outward = broadcastCount(members, planningGroupJid);
    let label;
    if (outward === 0 && members.length) label = 'this chat only — pick another for broadcast';
    else if (outward === 0) label = 'empty';
    else label = `${outward} group${outward === 1 ? '' : 's'}`;
    text += `${i + 1}. *${k}* (${label})\n`;
  });
  text += '\nReply with *only* the number or the exact set name · *cancel* to stop';
  return { text, setKeys: keys };
}

function parseSetChoice(body, setKeys) {
  const t = (body || '').trim();
  if (!t || !setKeys?.length) return null;
  const num = parseInt(t, 10);
  if (!Number.isNaN(num) && num >= 1 && num <= setKeys.length) {
    return setKeys[num - 1];
  }
  const lower = t.toLowerCase();
  const exact = setKeys.find((k) => k.toLowerCase() === lower);
  if (exact) return exact;
  return null;
}

/** Who a planning-group send is credited to in Schedule, Activity and Reach (same shape the dashboard uses). */
const PLANNING_ACTOR = { role: 'promotions', name: 'Planning group' };

const TIME_EXAMPLES = '*9am* · *9:30am* · *14:30* · *9am tomorrow* · *9am monday*';

const HELP_QUESTION =
  'What would you like to do?\n\n' +
  '• *Send a post* — swipe → Reply on it, then `@sandesha send` (or `send now`, `send at 6pm today`)\n' +
  '• *See scheduled* — `@sandesha queue`\n' +
  '• *Remove one* — `@sandesha cancel 1`';

const CHEERS = [
  "Let's make it happen! 🙏",
  'Off it goes! 🚀',
  'Onwards! ✨',
  'All set, here we go! 💪',
  'Spreading the word! 📣',
  'Consider it in motion! 🎉',
];

/** A random send-off added under each success message. */
const cheer = () => CHEERS[Math.floor(Math.random() * CHEERS.length)];

/** A light opening line, so the questions do not read like a form. */
const QUIPS = {
  confirm: [
    'Flyer is warmed up and doing stretches. 🤸',
    'Finger hovering over the button… 👆',
    'Last call before it goes on its world tour. 🌍',
    'Measure twice, forward once. 📏',
    'Phones across Vijayanagar are about to buzz. 📳',
  ],
  set: [
    'So many groups, only one of you. 🎯',
    'Who is the lucky audience today? 🎟️',
    'I can send anywhere, but I cannot read minds (yet). 🔮',
  ],
  when: [
    'Now, or shall we build some suspense? 🥁',
    'Timing is everything, ask any comedian. ⏱️',
    'Early bird or night owl? 🦉',
  ],
  quiet: [
    'Shhh… the groups are sleeping. 😴',
    'A ping at this hour wins no friends. 🌙',
  ],
  help: [
    'I am all ears, well, all text. 👂',
    'At your service, no chai required. ☕',
    'You called? I was just counting groups. 🤓',
  ],
  stop: [
    'Poof! It never happened. 🪄',
    'Brakes applied. Nothing went out. 🛑',
    'Back in the drawer it goes. 🗄️',
  ],
};
const quip = (kind) => QUIPS[kind][Math.floor(Math.random() * QUIPS[kind].length)];

/** One readable line saying why something failed. */
const reasonOf = (err) => String(err?.message || err || 'unknown error').split('\n')[0].slice(0, 200);

/** Commands the rules read exactly; anything wordier goes to the AI first. */
function isExactCommand(body) {
  const t = stripMentionTokens(body).toLowerCase().replace(/[!.]+$/, '').trim();
  return isCancel(t)
    || !!parsePlanningQueueCommand(t)
    || /^(\d+|yes|no)$/.test(t)
    || /^send(\s+(this|it|that)(\s+one)?(\s+out)?)?(\s+now|\s+at\s+\d{1,2}([.:]\d{2})?\s*(am|pm)?(\s+(today|tomorrow))?)?(\s+to\s+[\w-]+)?$/.test(t);
}

/** What to type next, for a reply that did not fit the step the wizard is waiting on. */
/** The set named in a send the rules understand completely, else null. */
function clearSendSetHint(body) {
  const { ok, when, timeStr, setHint } = parsePlanningCommand(body);
  if (!ok || !setHint) return null;
  if (when === 'schedule' && parseTimes(timeStr)) return setHint;
  const rest = stripMentionTokens(body).replace(`to ${setHint}`, ' ').replace(/\s+/g, ' ');
  return isExactCommand(rest) ? setHint : null;
}

function wrongReplyGuide(session) {
  const stop = 'To stop: *cancel*';
  if (session.step === 'await_set') {
    const list = (session.setKeys || []).map((k, i) => `${i + 1}. *${k}*`).join('\n');
    return (
      '❌ That is not one of the options.\n\n' +
      'Reply with *only* the number, or the exact set name:\n' +
      `${list}\n\n` +
      `Example: *1*\n${stop}`
    );
  }
  if (session.step === 'await_when') {
    return (
      '❌ I need a 1 or a 2.\n\n' +
      'Reply with *only*:\n' +
      '*1* — send now\n' +
      '*2* — schedule for later\n\n' +
      stop
    );
  }
  if (session.step === 'await_quiet') {
    return `Reply with *only* 1 or 2.\n${stop}`;
  }
  if (session.step === 'await_confirm') {
    return session.action === 'send'
      ? `Reply *yes* to confirm, or *no* to change.\n${stop}`
      : `Reply *1* for yes, or *2* for no.\n${stop}`;
  }
  if (session.step === 'await_time') {
    return (
      '❌ I could not read that as a time.\n\n' +
      `Reply with a time like:\n${TIME_EXAMPLES}\n\n` +
      stop
    );
  }
  return `❌ I did not understand that.\n\n${stop}`;
}

function createPlanningSendWizard(deps) {
  const {
    loadSets,
    botReply: sendReply,
    log,
    normalizePhoneDigits,
    getQuotedMessageSafe,
    resolveQuotedTextBundle,
    sendQuotedToSet,
    sendStoredDraftToSet,
    getPlanningChat,
    getPlanningGroupJid,
    parseScheduleTime,
    validateScheduleTarget,
    loadSchedules,
    saveSchedules,
    nextLocalScheduleId,
    formatTimeUntil,
    MEDIA_DIR,
    getMyNumber,
    configuredOperator,
    mentionAliases,
    getPlanningChatId,
    isBotReplyText,
    getQuotedText,
    findPromoIdByMessage,
    markPromoSentFromPlanning,
    linkScheduleToPromo,
    saveDraftMedia,
    findDraftByStanza,
    stanzaIdFromMsg,
    cancelScheduleById,
    findCachedMediaByStanza,
    onScheduleCreated,
    loadNicknames = () => ({}),
    saveNicknames,
    quiet,
    updateSchedule,
    summaryText,
  } = deps;
  const names = (hint, keys) => readSetNames(hint, keys, loadNicknames());
  const nameOf = (hint, keys) => names(hint, keys)?.key || null;

  const configuredOperators = normalizeOperatorAllowlist(configuredOperator, normalizePhoneDigits);
  const { interpret } = deps;
  // Replies to a message the AI read say so.
  const botReply = (msg, text) => sendReply(msg, msg.readByAi ? `${text}\n\n_🤖 Read by AI_` : text);

  function parseWhen(timeStr) {
    const m = String(timeStr || '').match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/);
    if (!m) return parseScheduleTime ? parseScheduleTime(timeStr) : null;
    const at = new Date(`${m[1]}T${m[2]}:00+05:30`);
    return at.getTime() > Date.now() ? at : null;
  }

  /** Every time asked for: the AI's stamp, typed words, or a date the server's parser knows. */
  function whenTimes(timeStr) {
    if (/^\d{4}-/.test(String(timeStr || ''))) {
      const at = parseWhen(timeStr);
      return at ? { times: [at], guessed: false } : null;
    }
    const read = parseTimes(timeStr);
    if (read) return read;
    const at = timeStr && parseScheduleTime ? parseScheduleTime(timeStr) : null;
    return at ? { times: [at], guessed: false } : null;
  }

  const inQuiet = (date) => !!quiet?.inQuietHours(date);

  /** When quiet hours end, on the hour (the server's answer can be up to 30 minutes past it). */
  function quietEnd(date) {
    const end = quiet.quietHoursEndAt(date).getTime() + IST_MS;
    return new Date(end - (end % 3600000) - IST_MS);
  }

  /** Ask before anything goes out, or is left waiting, inside quiet hours. True if it asked. */
  async function warnQuiet(msg, session, times) {
    const late = times ? times.filter(inQuiet) : inQuiet(new Date()) ? [new Date()] : [];
    if (session.quietOk || !late.length) return false;
    const end = quietEnd(late[0]);
    const chatId = session.chatId || chatIdFor(msg, null);
    touchSession(chatId, session.operatorId, { ...session, step: 'await_quiet', runAts: times?.map((t) => t.toISOString()) || null });
    await botReply(msg, `${quip('quiet')}\n\n` + (times
      ? `🌙 *${late.map(formatWhen).join(', ')}* is in quiet hours, so it would wait.\n\n*1* — schedule it for *${formatWhen(end)}*\n*2* — keep the time I gave\n\nTo stop: *cancel*`
      : `🌙 It is quiet hours now.\n\n*1* — send at *${formatWhen(end)}* instead\n*2* — send now anyway\n\nTo stop: *cancel*`));
    return true;
  }

  async function handleNickname(msg, cmd) {
    const saved = { ...loadNicknames() };
    if (cmd.action === 'nicknames') {
      const list = Object.entries(saved).map(([k, v]) => `• ${k} → *${v}*`).join('\n');
      await botReply(msg, list ? `*Nicknames*\n${list}` : 'No nicknames yet. Say e.g. *@sv seniors means center grps*');
      return true;
    }
    if (!saveNicknames) return false;
    if (cmd.action === 'forget') {
      const had = saved[loose(cmd.name)];
      delete saved[loose(cmd.name)];
      saveNicknames(saved);
      await botReply(msg, had ? `Forgot *${cmd.name}*.` : `I have no nickname *${cmd.name}*.`);
      return true;
    }
    const keys = Object.keys(loadSets() || {});
    const set = matchSetNames(cmd.setHint, keys);
    if (!set || set.includes('+')) return false;
    saveNicknames({ ...saved, [loose(cmd.name)]: set });
    await botReply(msg, `Got it: *${cmd.name}* means *${set}*.`);
    return true;
  }

  /** "move 2 to 8pm", "add 2 to bc": shown first, changed on *1*. */
  async function askChange(msg, chat, cmd) {
    const rows = listUpcomingSchedules(loadSchedules);
    let row = cmd.num ? rows[cmd.num - 1] : null;
    if (!row && cmd.at) {
      const wanted = whenTimes(cmd.at)?.times[0];
      const sameClock = wanted ? rows.filter((r) => new Date(r.runAt).getTime() % 86400000 === wanted.getTime() % 86400000) : [];
      if (sameClock.length === 1) [row] = sameClock;
    }
    if (!row || !updateSchedule) {
      await botReply(msg, `Which one? Use its number.\n\n${formatQueueMenu(rows)}`);
      return true;
    }
    const preview = String(row.message || '(media)').replace(/\s+/g, ' ').slice(0, 60);
    let patch;
    let question;
    if (cmd.action === 'move') {
      const at = whenTimes(cmd.timeStr)?.times[0];
      if (!at) {
        await botReply(msg, `I could not read that time.\nTry:\n${TIME_EXAMPLES}`);
        return true;
      }
      patch = { runAt: at.toISOString() };
      question = `Move "${preview}" → *${row.target}* to *${formatWhen(at)}*?${inQuiet(at) ? '\n🌙 That is in quiet hours, so it would wait.' : ''}`;
    } else {
      const sets = loadSets();
      const extra = nameOf(cmd.setHint, Object.keys(sets || {}));
      if (!extra || !row.isSet) {
        await botReply(msg, extra ? 'That one goes to a single chat, so I cannot add a set to it.' : `I know no set called *${cmd.setHint}*.`);
        return true;
      }
      const target = [...new Set(`${row.target}+${extra}`.toLowerCase().split('+'))].join('+');
      patch = { target };
      question = `Send "${preview}" to *${target}* (${broadcastCount(findSet(sets, target), getPlanningGroupJid?.())} groups) on *${formatWhen(new Date(row.runAt))}*?`;
    }
    const operatorId = resolveOperatorId(msg, configuredOperators, normalizePhoneDigits, getMyNumber);
    const chatId = chatIdFor(msg, chat);
    clearSession(chatId, operatorId);
    touchSession(chatId, operatorId, { step: 'await_confirm', action: 'change', changeId: row.id, patch });
    await botReply(msg, `${question}\n\n*1* — yes\n*2* — no`);
    return true;
  }

  /** Nothing goes out, now or later, without a *yes*. True if it asked for one. */
  async function askYes(msg, session, times) {
    if (session.confirmed) return false;
    const chatId = session.chatId || chatIdFor(msg, null);
    const outward = broadcastCount(findSet(loadSets(), session.setKey), getPlanningGroupJid?.());
    const at = times ? `on *${times.map(formatWhen).join('* and *')}*` : '*now*';
    const preview = String(session.messageText || '(flyer)').replace(/\s+/g, ' ').slice(0, 80);
    touchSession(chatId, session.operatorId, {
      ...session, step: 'await_confirm', action: 'send', runAts: times?.map((t) => t.toISOString()) || null,
    });
    await botReply(msg, `${quip('confirm')}\n\nSend this to *${session.setKey}* (${outward} group${outward === 1 ? '' : 's'}) ${at}?\n"${preview}"\n\nReply *yes* to confirm, or *no* to change.\nTo stop: *cancel*`);
    return true;
  }

  async function handleQueueCommand(msg, chat) {
    const cmd = parsePlanningQueueCommand(msg.body);
    if (!cmd) return false;

    const mentioned = isSandeshaMentioned(msg, getMyNumber?.(), mentionAliases, normalizePhoneDigits);
    if (!mentioned) return false;

    if (cmd.action === 'list') {
      const rows = listUpcomingSchedules(loadSchedules);
      await botReply(msg, formatQueueMenu(rows));
      return true;
    }

    if (cmd.action === 'summary') {
      if (!summaryText) return false;
      await botReply(msg, summaryText());
      return true;
    }

    if (cmd.action === 'nicknames' || cmd.action === 'nickname' || cmd.action === 'forget') {
      return handleNickname(msg, cmd);
    }

    if (cmd.action === 'move' || cmd.action === 'addSet') {
      return askChange(msg, chat, cmd);
    }

    if (cmd.action === 'cancelSchedule') {
      const rows = listUpcomingSchedules(loadSchedules);
      const idx = cmd.num - 1;
      if (idx < 0 || idx >= rows.length) {
        await botReply(msg, `No item *#${cmd.num}* in the queue. Reply *@sandesha queue* to see the list.`);
        return true;
      }
      const target = rows[idx];
      const ok = cancelScheduleById ? cancelScheduleById(target.id) : false;
      const preview = String(target.message || '(media)').replace(/\s+/g, ' ').trim();
      const short = preview.length > 40 ? `${preview.slice(0, 40)}…` : preview;
      if (ok) {
        await botReply(msg, `Cancelled *#${cmd.num}*: "${short}" → ${target.target}\n${cheer()}`);
      } else {
        await botReply(msg, `Could not cancel *#${cmd.num}* — it may have already gone out.`);
      }
      return true;
    }

    return false;
  }

  function chatIdFor(msg, chat) {
    const gid = getPlanningChatId ? getPlanningChatId(msg, chat) : null;
    return gid || msg?.from;
  }

  /**
   * New send: restarts the wizard (clears an old await_set session).
   * @sandesha/@sv + send, or reply-to-draft with send / send this now / send this at …
   */
  async function isFreshPlanningTrigger(msg, chat) {
    const parsed = parsePlanningCommand(msg.body);
    if (!parsed.ok) return false;
    const quoted = await getQuotedMessageSafe(msg, chat);
    if (!quoted) return false;
    if (isBotReplyText && getQuotedText && isBotReplyText(getQuotedText(quoted))) return false;

    return isSandeshaMentioned(msg, getMyNumber?.(), mentionAliases, normalizePhoneDigits);
  }

  async function saveQuotedMedia(quotedMsg, stanzaHint) {
    if (!quotedMsg?.hasMedia || !saveDraftMedia) return null;
    try {
      return await saveDraftMedia(quotedMsg, stanzaHint || stanzaIdFromMsg?.(quotedMsg) || null);
    } catch (err) {
      log(`[PLANNING] save draft media: ${err.message}`);
      return null;
    }
  }

  async function ensurePlanningMediaFile(session, quotedMsg, refreshQuoted) {
    const stanza = session.quotedStanzaId || null;
    let filePath = session.filePath || null;
    if (filePath && fs.existsSync(filePath)) return filePath;
    if (findCachedMediaByStanza && stanza) {
      filePath = findCachedMediaByStanza(stanza);
      if (filePath && fs.existsSync(filePath)) return filePath;
    }
    let draft = quotedMsg;
    if (!draft && findDraftByStanza && stanza) {
      draft = await findDraftByStanza(stanza);
    }
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (draft?.hasMedia) {
        filePath = await saveQuotedMedia(draft, stanza);
        if (filePath && fs.existsSync(filePath)) return filePath;
      }
      if (attempt < 4) {
        await sleep(attempt * 1200);
        if (refreshQuoted) draft = await refreshQuoted();
      }
    }
    return null;
  }

  const MEDIA_REQUIRED_REPLY =
    '❌ Could not save the flyer/video from WhatsApp.\n\n' +
    '1. Post the image/video **in this planning group** again\n' +
    '2. Wait ~5 seconds (look for `[PLANNING-MEDIA] saved` in logs)\n' +
    '3. Reply to **that post** with `@sandesha send this now`\n\n' +
    'On the Pi after updating code: `npm install` then `./sandesha.sh restart` (applies the WhatsApp media patch).';

  async function resolveTriggerQuotedMsg(msg, session) {
    if (session.quotedStanzaId && findDraftByStanza) {
      const byStanza = await findDraftByStanza(session.quotedStanzaId);
      if (byStanza) return byStanza;
    }
    if (session.quotedMsgId && deps.getMessageById) {
      try {
        const draft = await deps.getMessageById(session.quotedMsgId);
        if (draft) return draft;
      } catch (err) {
        log(`[PLANNING] load draft by id: ${err.message}`);
      }
    }

    let planningChat = null;
    if (getPlanningChat) {
      try {
        planningChat = await getPlanningChat();
      } catch (err) {
        log(`[PLANNING] planning chat: ${err.message}`);
      }
    }

    let triggerMsg = msg;
    if (!msg?.hasQuotedMsg && session.triggerMsgId && deps.getMessageById) {
      try {
        const loaded = await deps.getMessageById(session.triggerMsgId);
        if (loaded) triggerMsg = loaded;
      } catch (err) {
        log(`[PLANNING] load trigger msg: ${err.message}`);
      }
    }
    return getQuotedMessageSafe(triggerMsg, planningChat);
  }

  async function executeSendNow(msg, session) {
    if (await warnQuiet(msg, session, null)) return;
    if (await askYes(msg, session, null)) return;
    const runSession = { ...session };
    let quotedMsg = await resolveTriggerQuotedMsg(msg, runSession);

    if (runSession.hadMedia) {
      runSession.filePath = await ensurePlanningMediaFile(runSession, quotedMsg, async () => {
        quotedMsg = await resolveTriggerQuotedMsg(msg, runSession);
        return quotedMsg;
      });
      if (!runSession.filePath) {
        await botReply(msg, MEDIA_REQUIRED_REPLY);
        return;
      }
    }

    // One shared id ties every group's copy to the same post in Reach and Activity
    // (the board post's id when the draft is one, so they line up with its Schedule row).
    const sendContext = {
      via: 'planning-group',
      corrId: String(session.sourcePromoId || `planning-${Date.now()}`),
      actor: PLANNING_ACTOR,
      message: String(runSession.messageText || '').slice(0, 200),
    };
    runSession.sendContext = sendContext;

    let sent = false;
    if (runSession.filePath || (runSession.messageText && !runSession.hadMedia)) {
      sent = await sendStoredDraftToSet(session.setKey, runSession, msg);
    } else if (quotedMsg) {
      sent = await sendQuotedToSet(session.setKey, quotedMsg, msg, {
        filePathFallback: runSession.filePath,
        hadMedia: runSession.hadMedia,
        sendContext,
      });
    } else {
      await botReply(msg, '❌ Could not load the quoted draft anymore. Start again with @sandesha send on a fresh reply.');
      return;
    }
    if (sent && session.sourcePromoId && markPromoSentFromPlanning) {
      await markPromoSentFromPlanning(session.sourcePromoId, { setKey: session.setKey });
    }
  }

  async function executeSchedule(msg, session, timeStr) {
    const times = session.runAts?.map((t) => new Date(t)) || whenTimes(timeStr)?.times;
    if (!times) {
      await botReply(msg, wrongReplyGuide({ step: 'await_time' }));
      // Keep everything the wizard knows, so the corrected time still has its set and draft.
      touchSession(session.chatId || chatIdFor(msg, null), session.operatorId, { ...session, step: 'await_time' });
      return;
    }
    if (await warnQuiet(msg, session, times)) return;
    if (await askYes(msg, session, times)) return;

    const setKey = session.setKey;
    try {
      await validateScheduleTarget(setKey);
    } catch (e) {
      await botReply(msg, `Cannot schedule to "${setKey}": ${e.message}`);
      return;
    }

    const quotedMsg = await resolveTriggerQuotedMsg(msg, session);

    let messageText = session.messageText || '';
    let filePath = session.filePath || null;

    if (quotedMsg) {
      const bundle = await resolveQuotedTextBundle(quotedMsg);
      messageText = (bundle.text || bundle.inlineText || bundle.companionText || '').trim();
    }
    if (session.hadMedia) {
      filePath = await ensurePlanningMediaFile(session, quotedMsg, async () => (
        resolveTriggerQuotedMsg(msg, session)
      ));
      if (!filePath) {
        await botReply(msg, MEDIA_REQUIRED_REPLY);
        return;
      }
    }

    if (!messageText && !filePath) {
      await botReply(msg, '❌ Nothing to schedule (no text or media in the quoted draft).');
      return;
    }

    const schedules = loadSchedules();
    const made = times.map((runAt) => {
      const schedule = {
        id: nextLocalScheduleId(schedules),
        message: messageText || '(media)',
        target: setKey,
        isSet: true,
        runAt: runAt.toISOString(),
        createdAt: new Date().toISOString(),
        createdBy: PLANNING_ACTOR,
        createdByPhone: session.operatorId || null,
        source: 'planning-group',
      };
      if (filePath) schedule.filePath = filePath;
      if (session.sourcePromoId) schedule.sourceId = String(session.sourcePromoId);
      schedules.push(schedule);
      return schedule;
    });
    saveSchedules(schedules);
    for (const schedule of made) {
      try { onScheduleCreated?.(schedule); } catch (err) { log(`[PLANNING] activity note failed: ${err.message}`); }
    }
    if (session.sourcePromoId && linkScheduleToPromo) {
      await linkScheduleToPromo(session.sourcePromoId, made[0].id);
    }

    const preview = made[0].message.length > 80 ? `${made[0].message.substring(0, 80)}…` : made[0].message;
    const when = times.length === 1
      ? `Will send: ${times[0].toLocaleString()}\n(${formatTimeUntil(times[0])})`
      : `Will send ${times.length} times:\n${times.map((t) => `• ${formatWhen(t)}`).join('\n')}`;
    await botReply(msg, `Scheduled! ✅\n"${preview}" → *${setKey}* (set)\n${when}\n\n${cheer()}`);
  }

  async function proceedAfterSetKey(msg, operatorId, chat, session, setKey) {
    const chatId = chatIdFor(msg, chat);
    const sets = loadSets();
    const members = findSet(sets, setKey);
    const outward = broadcastCount(members, getPlanningGroupJid?.());
    if (!members || members.length === 0) {
      await botReply(msg, `Set "${setKey}" has no groups. Pick another set or *cancel*.`);
      return true;
    }
    if (outward === 0) {
      await botReply(
        msg,
        `*${setKey}* is only this planning chat — not an outward send. Pick e.g. *vjn_sub_center_grps* or *cancel*.`,
      );
      return true;
    }

    const runSession = { ...session, setKey };

    if (session.when === 'now') {
      clearSession(chatId, operatorId);
      await executeSendNow(msg, runSession);
      return true;
    }

    if (session.when === 'schedule' && session.timeStr) {
      if (!whenTimes(session.timeStr)) {
        await botReply(
          msg,
          `Could not understand time: "${session.timeStr}"\nTry: 6pm today, 9am tomorrow, 9:30am monday`,
        );
        touchSession(chatId, operatorId, { ...runSession, step: 'await_time' });
        return true;
      }
      clearSession(chatId, operatorId);
      await executeSchedule(msg, runSession, session.timeStr);
      return true;
    }

    touchSession(chatId, operatorId, { step: 'await_when', setKey });
    await botReply(msg, `${quip('when')}\n\nSet: *${setKey}* (${outward} groups)\n\nReply with *only*:\n*1* — send now\n*2* — schedule for later\n\nTo stop: *cancel*`);
    return true;
  }

  /** The quoted post, ready to send: its text, saved flyer and set list. Replies and returns null if it cannot be. */
  async function prepareDraft(msg, chat, quotedMsg) {
    const bundle = await resolveQuotedTextBundle(quotedMsg);
    const messageText = (bundle.text || bundle.inlineText || bundle.companionText || '').trim();
    if (!messageText && !quotedMsg.hasMedia) {
      await botReply(msg, '❌ Quoted message has no text or media to send.');
      return null;
    }

    const menu = formatSetsMenu(loadSets(), getPlanningGroupJid?.());
    if (menu.setKeys.length === 0) {
      await botReply(msg, menu.text);
      return null;
    }

    let sourcePromoId = null;
    if (findPromoIdByMessage && messageText) {
      sourcePromoId = findPromoIdByMessage(messageText) || null;
      if (sourcePromoId) log(`[PLANNING] Linked draft to board post ${sourcePromoId}`);
    }

    const quotedStanzaId = stanzaIdFromMsg?.(quotedMsg) || null;
    let filePath = null;
    if (quotedMsg.hasMedia) {
      filePath = await ensurePlanningMediaFile(
        { filePath: null, quotedStanzaId, hadMedia: true },
        quotedMsg,
        async () => getQuotedMessageSafe(msg, chat),
      );
      if (!filePath) {
        await botReply(msg, MEDIA_REQUIRED_REPLY);
        return null;
      }
    }

    return {
      menu,
      patch: {
        step: 'await_set',
        setKeys: menu.setKeys,
        triggerMsgId: msgSerializedId(msg),
        messageText,
        quotedMsgId: msgSerializedId(quotedMsg),
        quotedStanzaId,
        sourcePromoId,
        filePath,
        hadMedia: !!quotedMsg.hasMedia,
      },
    };
  }

  const STEP_QUESTIONS = {
    await_set: 'which set to send to',
    await_when: 'send now (1) or later (2)',
    await_time: 'what time',
    await_confirm: 'to confirm (yes or no)',
    await_quiet: 'what to do about quiet hours (1 or 2)',
  };

  /** A free-worded mention. False when the AI cannot answer, so the built-in commands take over. */
  async function handleWithAi(msg, operatorId, chat) {
    const chatId = chatIdFor(msg, chat);
    const session = getSession(chatId, operatorId);
    const quotedMsg = await getQuotedMessageSafe(msg, chat);
    // Replying to the bot's own question is a follow-up, not a new post.
    const draftMsg = quotedMsg && !(isBotReplyText && getQuotedText && isBotReplyText(getQuotedText(quotedMsg))) ? quotedMsg : null;
    const sets = loadSets();

    let ai;
    try {
      ai = await interpret({
        text: stripMentionTokens(msg.body),
        setKeys: Object.keys(sets || {}),
        now: new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata' }).slice(0, 16)
          + ` (${new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long' })})`,
        hasDraft: !!(draftMsg || session),
        step: session ? STEP_QUESTIONS[session.step] : null,
      });
    } catch (err) {
      log(`[PLANNING] AI unavailable, using commands: ${err.message}`);
      return false;
    }
    msg.readByAi = true;
    log(`[PLANNING] AI read the message: intent=${ai.intent} set=${ai.set || '-'} when=${ai.when || '-'}`);

    if (ai.intent === 'queue') {
      await botReply(msg, formatQueueMenu(listUpcomingSchedules(loadSchedules)));
      return true;
    }

    if (ai.intent === 'stop' && session) {
      clearSession(chatId, operatorId);
      await botReply(msg, `Planning send cancelled. ${quip('stop')}`);
      return true;
    }

    if (ai.intent === 'cancel_item') {
      const rows = listUpcomingSchedules(loadSchedules);
      const target = ai.number ? rows[ai.number - 1] : null;
      if (!target) {
        await botReply(msg, `Which one should I remove?\n\n${formatQueueMenu(rows)}`);
        return true;
      }
      clearSession(chatId, operatorId);
      touchSession(chatId, operatorId, { step: 'await_confirm', action: 'remove', cancelId: target.id });
      const preview = String(target.message || '(media)').replace(/\s+/g, ' ').slice(0, 60);
      await botReply(msg, `Remove "${preview}" → *${target.target}*?\n\n*1* — yes\n*2* — no`);
      return true;
    }

    if (ai.intent !== 'send') {
      await botReply(msg, ai.reply ? `${ai.reply}\n\n${HELP_QUESTION}` : HELP_QUESTION);
      return true;
    }

    let current = session && session.action !== 'remove' ? session : null;
    if (draftMsg) {
      const draft = await prepareDraft(msg, chat, draftMsg);
      if (!draft) return true;
      clearSession(chatId, operatorId);
      current = draft.patch;
    }
    if (!current) {
      await botReply(msg, 'Which post should I send? Swipe → Reply on it, then tag me with the set and time.');
      return true;
    }

    const next = touchSession(chatId, operatorId, {
      ...current,
      when: ai.when || current.when || null,
      timeStr: ai.time || (ai.when === 'now' ? null : current.timeStr || null),
      viaAi: true,
    });
    // A set named in the message still counts if the AI did not pick it up.
    const parsed = parsePlanningCommand(msg.body);
    const named = nameOf(parsed.setHint, Object.keys(sets || {}));
    // The AI gives one time; several typed in the message win.
    if (parsed.timeStr && parseTimes(parsed.timeStr)?.times.length > 1) Object.assign(next, { when: 'schedule', timeStr: parsed.timeStr });
    // The AI names one set only, so several named in the message win.
    const setKey = (named?.includes('+') ? named : ai.set) || named || next.setKey;
    if (setKey) return proceedAfterSetKey(msg, operatorId, chat, next, setKey);
    touchSession(chatId, operatorId, { step: 'await_set' });
    await botReply(msg, formatSetsMenu(sets, getPlanningGroupJid?.()).text);
    return true;
  }

  async function tryStartFromTrigger(msg, operatorId, chat) {
    const chatId = chatIdFor(msg, chat);
    const parsed = parsePlanningCommand(msg.body);
    if (!parsed.ok) return false;

    const quotedMsg = await getQuotedMessageSafe(msg, chat);
    if (!quotedMsg) {
      await botReply(
        msg,
        'Reply to the draft (swipe → Reply), then e.g.\n`@sandesha send this` (or `send it`)\n`@sandesha send this now`\n`@sandesha send this at 6pm today`\n`@sandesha send this now to vjn_sub_center_grps`',
      );
      return true;
    }
    if (isBotReplyText && getQuotedText && isBotReplyText(getQuotedText(quotedMsg))) {
      await botReply(msg, 'Reply to the *flyer* or draft — not Sandesha\'s hint message.');
      return true;
    }

    const draft = await prepareDraft(msg, chat, quotedMsg);
    if (!draft) return true;
    const { text, setKeys } = draft.menu;
    const sessionPatch = { ...draft.patch, when: parsed.when ?? null, timeStr: parsed.timeStr || null, viaAi: false };

    const picked = names(parsed.setHint, setKeys);
    const hintedSet = picked?.key;
    if (hintedSet) {
      touchSession(chatId, operatorId, { ...sessionPatch, guessed: picked.guessed, quietOk: false, runAts: null });
      return proceedAfterSetKey(msg, operatorId, chat, getSession(chatId, operatorId), hintedSet);
    }

    touchSession(chatId, operatorId, sessionPatch);
    if (parsed.when === 'now') {
      await botReply(msg, `${text}\n\n_(You said *now* — pick a set, then say *yes* to send.)_`);
    } else if (parsed.when === 'schedule' && parsed.timeStr) {
      await botReply(msg, `${text}\n\n_(Scheduled for *${parsed.timeStr}* after you pick a set.)_`);
    } else {
      await botReply(msg, text);
    }
    return true;
  }

  async function handleSession(msg, operatorId, chat) {
    const chatId = chatIdFor(msg, chat);
    const session = getSession(chatId, operatorId);
    if (!session) return false;

    // @sandesha / @sv starts the wizard; once it is running, plain replies carry on.
    // A mention is still accepted. Without one, chatter that is not an answer is ignored.
    const mentioned = isSandeshaMentioned(msg, getMyNumber?.(), mentionAliases, normalizePhoneDigits);
    const text = stripMentionTokens(msg.body).trim();
    // Anything that is not an answer to the current step gets told what to type.
    // (A new flyer or sticker posted mid-wizard has no text and is left alone.)
    const guide = async () => {
      if (!mentioned && (msg.hasMedia || !text)) return false;
      await botReply(msg, wrongReplyGuide(session));
      return true;
    };
    if (!text) return guide();

    if (isCancel(text)) {
      clearSession(chatId, operatorId);
      await botReply(msg, `Planning send cancelled. ${quip('stop')}`);
      return true;
    }

    try {
      if (session.step === 'await_quiet') {
        if (text !== '1' && text !== '2') return guide();
        const runSession = { ...session, quietOk: true };
        const end = quietEnd(session.runAts ? new Date(session.runAts.find((t) => inQuiet(new Date(t)))) : new Date());
        clearSession(chatId, operatorId);
        if (text === '1') {
          runSession.runAts = session.runAts
            ? session.runAts.map((t) => (inQuiet(new Date(t)) ? quietEnd(new Date(t)).toISOString() : t))
            : [end.toISOString()];
          await executeSchedule(msg, runSession, session.timeStr);
        } else if (session.runAts) {
          await executeSchedule(msg, runSession, session.timeStr);
        } else {
          await executeSendNow(msg, runSession);
        }
        return true;
      }

      if (session.step === 'await_confirm') {
        const answer = text.toLowerCase();
        // A send takes the word itself; a change to the queue also takes 1.
        if (answer === 'yes' || (answer === '1' && session.action !== 'send')) {
          const runSession = { ...session, confirmed: true };
          clearSession(chatId, operatorId);
          if (session.action === 'change') {
            const ok = updateSchedule(session.changeId, session.patch);
            await botReply(msg, ok ? `Changed ✅\n${cheer()}` : '❌ Could not change it.\nReason: it is no longer in the queue.');
          } else if (session.action === 'remove') {
            const ok = cancelScheduleById ? cancelScheduleById(session.cancelId) : false;
            await botReply(msg, ok ? `Removed ✅\n${cheer()}` : '❌ Could not remove it.\nReason: it is no longer in the queue (it may have already gone out).');
          } else if (session.runAts) {
            await executeSchedule(msg, runSession, session.timeStr);
          } else {
            await executeSendNow(msg, runSession);
          }
          return true;
        }
        if (answer === '2' || answer === 'no') {
          if (session.action === 'remove' || session.action === 'change') {
            clearSession(chatId, operatorId);
            await botReply(msg, 'Kept it.');
            return true;
          }
          touchSession(chatId, operatorId, { step: 'await_set', setKey: null, when: null, timeStr: null, viaAi: false, runAts: null, quietOk: false });
          await botReply(msg, formatSetsMenu(loadSets(), getPlanningGroupJid?.()).text);
          return true;
        }
        return guide();
      }

      if (session.step === 'await_set') {
        const picked = names(text, session.setKeys);
        if (!picked) return guide();
        return proceedAfterSetKey(msg, operatorId, chat, { ...session, guessed: picked.guessed }, picked.key);
      }

      if (session.step === 'await_when') {
        const choice = text.trim();
        if (choice === '1') {
          const runSession = { ...session };
          clearSession(chatId, operatorId);
          await executeSendNow(msg, runSession);
          return true;
        }
        if (choice === '2') {
          touchSession(chatId, operatorId, { step: 'await_time', setKey: session.setKey });
          await botReply(
            msg,
            `When should it go out?\nReply with a time like:\n${TIME_EXAMPLES}\n\nTo stop: *cancel*`,
          );
          return true;
        }
        return guide();
      }

      if (session.step === 'await_time') {
        clearSession(chatId, operatorId);
        await executeSchedule(msg, session, text);
        return true;
      }

      clearSession(chatId, operatorId);
      return false;
    } catch (err) {
      log(`[PLANNING] wizard error: ${err.message}`);
      clearSession(chatId, operatorId);
      await botReply(msg, `❌ That did not work.\nReason: ${reasonOf(err)}`);
      return true;
    }
  }

  async function handleIngress(msg, chat) {
    try {
      return await routeIngress(msg, chat);
    } catch (err) {
      log(`[PLANNING] error: ${err.message}`);
      await botReply(msg, `❌ That did not work.\nReason: ${reasonOf(err)}`);
      return true;
    }
  }

  async function routeIngress(msg, chat) {
    if (!configuredOperators.length) return false;
    if ((msg.body || '').includes('Reply to the draft first')) return false;

    const operatorId = resolveOperatorId(
      msg,
      configuredOperators,
      normalizePhoneDigits,
      getMyNumber,
    );
    if (!operatorId) return false;

    const chatId = chatIdFor(msg, chat);
    const mentioned = isSandeshaMentioned(msg, getMyNumber?.(), mentionAliases, normalizePhoneDigits);

    if (mentioned && interpret && stripMentionTokens(msg.body) && !isExactCommand(msg.body)
      // A known set and nothing unread: the rules take it, without the AI.
      && !parsePlanningQueueCommand(msg.body)
      && !nameOf(clearSendSetHint(msg.body), Object.keys(loadSets() || {}))) {
      // An exact set name or a readable time, typed as an answer, needs no AI.
      const session = getSession(chatId, operatorId);
      const text = stripMentionTokens(msg.body);
      const isAnswer = (session?.step === 'await_set' && nameOf(text, session.setKeys))
        || (session?.step === 'await_time' && whenTimes(text));
      if (!isAnswer && await handleWithAi(msg, operatorId, chat)) return true;
    }

    if (await handleQueueCommand(msg, chat)) return true;

    // New @sandesha/@sv send always restarts the wizard (do not treat "send" as a set name).
    if (await isFreshPlanningTrigger(msg, chat)) {
      clearSession(chatId, operatorId);
      return tryStartFromTrigger(msg, operatorId, chat);
    }

    if (await handleSession(msg, operatorId, chat)) return true;

    if (
      !getSession(chatId, operatorId) &&
      isCancel(msg.body) &&
      isSandeshaMentioned(msg, getMyNumber?.(), mentionAliases, normalizePhoneDigits)
    ) {
      await botReply(
        msg,
        'No send wizard in progress.\n*@sandesha queue* — numbered list of scheduled sends\n*@sandesha cancel 1* — remove item #1 from the queue',
      );
      return true;
    }

    if (!mentioned) return false;

    if (parsePlanningCommand(msg.body).ok) {
      await botReply(
        msg,
        'Reply to the draft (swipe → Reply), then e.g.\n`@sandesha send this` (or `send it`)\n`@sandesha send this now`\n`@sandesha send this at 6pm today`\n`@sandesha send this now to vjn_sub_center_grps`\n\n*@sandesha queue* · *@sandesha cancel 1* (scheduled sends)',
      );
      return true;
    }

    // A tag never goes unanswered.
    await botReply(msg, `${quip('help')}\n\n${HELP_QUESTION}`);
    return true;
  }

  return { handleSession, tryStartFromTrigger, handleIngress, handleSessionForOperator: handleSession };
}

module.exports = {
  PLANNING_ACTOR,
  createPlanningSendWizard,
  cheer,
  reasonOf,
  clearSendSetHint,
  parsePlanningCommand,
  parsePlanningQueueCommand,
  listUpcomingSchedules,
  formatQueueMenu,
  parsePlanningOperators,
  stripMentionTokens,
  isSandeshaMentioned,
  isAllowedPlanningOperator,
  resolveOperatorId,
  formatSetsMenu,
  parseSetChoice,
  extractAuthorJid,
};
