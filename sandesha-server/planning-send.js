'use strict';

const path = require('path');
const fs = require('fs');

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

  let setHint = null;
  const mayIncludeSet = new RegExp(`\\bsend${THIS}\\s+(?:now|at\\b)`, 'i').test(remainder)
    || new RegExp(`^send(?:\\s+(?:this|it|that)(?:\\s+one)?(?:\\s+out)?)\\s+to\\s+`, 'i').test(remainder);
  if (mayIncludeSet) {
    const toMatch = remainder.match(
      // Set names may be typed with spaces: "to hatha yoga vols now".
      /\bto\s+([a-z0-9_-]+(?:\s+(?!(?:now|at|today|tomorrow)\b)[a-z0-9_-]+)*)/i,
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
  let text = '📋 *Pick a set to send to:*\n\n';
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
/** The set named in a send that states set and time with no other words, else null. */
function clearSendSetHint(body) {
  const { ok, when, setHint } = parsePlanningCommand(body);
  if (!ok || !when || !setHint) return null;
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
  if (session.step === 'await_confirm') {
    return `Reply *1* for yes, or *2* to change.\n${stop}`;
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
  } = deps;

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

  async function handleQueueCommand(msg) {
    const cmd = parsePlanningQueueCommand(msg.body);
    if (!cmd) return false;

    const mentioned = isSandeshaMentioned(msg, getMyNumber?.(), mentionAliases, normalizePhoneDigits);
    if (!mentioned) return false;

    if (cmd.action === 'list') {
      const rows = listUpcomingSchedules(loadSchedules);
      await botReply(msg, formatQueueMenu(rows));
      return true;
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
    const runAt = parseWhen(timeStr);
    if (!runAt) {
      await botReply(msg, wrongReplyGuide({ step: 'await_time' }));
      // Keep everything the wizard knows, so the corrected time still has its set and draft.
      touchSession(session.chatId || chatIdFor(msg, null), session.operatorId, { ...session, step: 'await_time' });
      return;
    }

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
    const runAtIso = runAt.toISOString();
    const targetNorm = setKey.toLowerCase();
    const schedule = {
      id: nextLocalScheduleId(schedules),
      message: messageText || '(media)',
      target: setKey,
      isSet: true,
      runAt: runAtIso,
      createdAt: new Date().toISOString(),
      createdBy: PLANNING_ACTOR,
      createdByPhone: session.operatorId || null,
      source: 'planning-group',
    };
    if (filePath) schedule.filePath = filePath;
    if (session.sourcePromoId) schedule.sourceId = String(session.sourcePromoId);

    schedules.push(schedule);
    saveSchedules(schedules);
    try { onScheduleCreated?.(schedule); } catch (err) { log(`[PLANNING] activity note failed: ${err.message}`); }
    if (session.sourcePromoId && linkScheduleToPromo) {
      await linkScheduleToPromo(session.sourcePromoId, schedule.id);
    }

    const timeUntil = formatTimeUntil(runAt);
    await botReply(
      msg,
      `Scheduled! ✅\n"${schedule.message.substring(0, 80)}${schedule.message.length > 80 ? '…' : ''}" → *${setKey}* (set)\nWill send: ${runAt.toLocaleString()}\n(${timeUntil})\n\n${cheer()}`,
    );
  }

  function resolveSetHint(hint, setKeys) {
    if (!hint || !setKeys?.length) return null;
    const fromNum = parseSetChoice(hint, setKeys);
    if (fromNum) return fromNum;
    const lower = String(hint).toLowerCase();
    const exact = setKeys.find((k) => k.toLowerCase() === lower);
    if (exact) return exact;
    // "to hatha yoga vols" / "testing_sandesha" vs "hatha_yoga_vols" / "testing-sandesha"
    const loose = (v) => v.toLowerCase().replace(/[\s_-]+/g, '');
    return setKeys.find((k) => loose(k) === loose(lower)) || null;
  }

  async function proceedAfterSetKey(msg, operatorId, chat, session, setKey) {
    const chatId = chatIdFor(msg, chat);
    const sets = loadSets();
    const members = sets[setKey] || sets[setKey.toLowerCase()];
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

    // Anything the AI read is repeated back before it goes out.
    if (session.viaAi && (session.when === 'now' || (session.when === 'schedule' && parseWhen(session.timeStr)))) {
      const at = session.when === 'now' ? null : parseWhen(session.timeStr).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
      });
      const preview = String(session.messageText || '(flyer)').replace(/\s+/g, ' ').slice(0, 80);
      touchSession(chatId, operatorId, { ...runSession, step: 'await_confirm', action: 'send' });
      await botReply(msg, `Send this to *${setKey}* (${outward} group${outward === 1 ? '' : 's'}) ${at ? `on *${at}*` : '*now*'}?\n"${preview}"\n\n*1* — yes\n*2* — change\n\nTo stop: *cancel*`);
      return true;
    }

    if (session.when === 'now') {
      clearSession(chatId, operatorId);
      await executeSendNow(msg, runSession);
      return true;
    }

    if (session.when === 'schedule' && session.timeStr) {
      const runAt = parseWhen(session.timeStr);
      if (!runAt) {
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
    await botReply(msg, `Set: *${setKey}* (${outward} groups)\n\nReply with *only*:\n*1* — send now\n*2* — schedule for later\n\nTo stop: *cancel*`);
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
    await_confirm: 'to confirm the send (yes or change)',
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
      await botReply(msg, 'Planning send cancelled.');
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
    const named = resolveSetHint(parsePlanningCommand(msg.body).setHint, Object.keys(sets || {}));
    const setKey = ai.set || named || next.setKey;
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

    const hintedSet = resolveSetHint(parsed.setHint, setKeys);
    if (hintedSet) {
      touchSession(chatId, operatorId, sessionPatch);
      return proceedAfterSetKey(msg, operatorId, chat, getSession(chatId, operatorId), hintedSet);
    }

    touchSession(chatId, operatorId, sessionPatch);
    if (parsed.when === 'now') {
      await botReply(msg, `${text}\n\n_(You said *now* — pick a set and it will send immediately.)_`);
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
      await botReply(msg, 'Planning send cancelled.');
      return true;
    }

    try {
      if (session.step === 'await_confirm') {
        const answer = text.toLowerCase();
        if (answer === '1' || answer === 'yes') {
          const runSession = { ...session };
          clearSession(chatId, operatorId);
          if (session.action === 'remove') {
            const ok = cancelScheduleById ? cancelScheduleById(session.cancelId) : false;
            await botReply(msg, ok ? `Removed ✅\n${cheer()}` : '❌ Could not remove it.\nReason: it is no longer in the queue (it may have already gone out).');
          } else if (session.when === 'now') {
            await executeSendNow(msg, runSession);
          } else {
            await executeSchedule(msg, runSession, session.timeStr);
          }
          return true;
        }
        if (answer === '2' || answer === 'no') {
          if (session.action === 'remove') {
            clearSession(chatId, operatorId);
            await botReply(msg, 'Kept it.');
            return true;
          }
          touchSession(chatId, operatorId, { step: 'await_set', setKey: null, when: null, timeStr: null, viaAi: false });
          await botReply(msg, formatSetsMenu(loadSets(), getPlanningGroupJid?.()).text);
          return true;
        }
        return guide();
      }

      if (session.step === 'await_set') {
        const setKey = parseSetChoice(text, session.setKeys);
        if (!setKey) return guide();
        return proceedAfterSetKey(msg, operatorId, chat, session, setKey);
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
      // Set and time both plain to the rules: no AI wait, no confirmation.
      && !resolveSetHint(clearSendSetHint(msg.body), Object.keys(loadSets() || {}))) {
      // An exact set name or a readable time, typed as an answer, needs no AI.
      const session = getSession(chatId, operatorId);
      const text = stripMentionTokens(msg.body);
      const isAnswer = (session?.step === 'await_set' && parseSetChoice(text, session.setKeys))
        || (session?.step === 'await_time' && parseScheduleTime?.(text));
      if (!isAnswer && await handleWithAi(msg, operatorId, chat)) return true;
    }

    if (await handleQueueCommand(msg)) return true;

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
    await botReply(msg, HELP_QUESTION);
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
