'use strict';

/**
 * Reads a free-worded "@sandesha ..." message from a Msg admin with a text model on OpenRouter
 * (same key as the volunteer photo reader). Only the message, the set names and the current time
 * are sent, never the flyer or caption, and only to providers that do not store or train on
 * prompts, unless allowTraining is set for a free model (OPENROUTER_PLANNING_MODEL).
 * It only says what was asked: the wizard confirms before anything goes out.
 * Throws when not answered in time, so the caller falls back to the built-in commands.
 */

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const INTENTS = ['send', 'queue', 'cancel_item', 'stop', 'other'];

function systemPrompt({ setKeys, now, hasDraft, step }) {
  return [
    'You read one WhatsApp message from an admin who schedules flyers and posts to groups.',
    'The message may be in English, Kannada, Hindi or a mix.',
    'Reply with ONLY a JSON object with these keys:',
    '"intent": "send" (send or schedule a post, or change the set or time of the one being arranged), "queue" (what is scheduled), "cancel_item" (remove a scheduled item), "stop" (abandon the one being arranged), or "other".',
    `"set": the set it should go to, copied exactly from this list, else null: ${JSON.stringify(setKeys)}`,
    '"when": "now", "later", or null if not said.',
    '"time": "YYYY-MM-DD HH:MM" (24-hour, India time) if a time was said, else null. A day with no clock time is null.',
    '"number": the queue item number for cancel_item, else null.',
    '"reply": for "other" only, one short friendly question in the admin\'s language asking what they want (send, schedule, see queue, cancel), else null.',
    'Never guess a set or a time that was not said.',
    `Now in India: ${now}. A post is ${hasDraft ? '' : 'not '}attached.${step ? ` The admin was just asked: ${step}.` : ''}`,
  ].join('\n');
}

/** The model's answer, with anything unexpected dropped. */
function parseIntent(content, setKeys) {
  const s = String(content || '');
  const from = s.indexOf('{');
  const to = s.lastIndexOf('}');
  if (from < 0 || to <= from) throw new Error('The model did not return JSON.');
  const r = JSON.parse(s.slice(from, to + 1));
  if (!INTENTS.includes(r.intent)) throw new Error('The model returned an unknown intent.');
  const time = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(r.time) ? r.time : null;
  const number = Number(r.number);
  return {
    intent: r.intent,
    set: (setKeys || []).includes(r.set) ? r.set : null,
    when: time ? 'schedule' : r.when === 'now' ? 'now' : r.when === 'later' ? 'schedule' : null,
    time,
    number: Number.isInteger(number) && number > 0 ? number : null,
    reply: typeof r.reply === 'string' ? r.reply.replace(/@/g, '').trim().slice(0, 300) : '',
  };
}

function createPlanningAi({ apiKey, models, zdr = false, allowTraining = false, fetchImpl = globalThis.fetch, timeoutMs = 12000, log = () => {} }) {
  const list = String(models || '').split(',').map((m) => m.trim()).filter(Boolean).slice(0, 2);
  if (!apiKey || !list.length) return null; // not configured: built-in commands only

  return async function interpret({ text, setKeys, now, hasDraft, step }) {
    let lastErr = 'No model answered.';
    for (const model of list) {
      // Free models need their provider to be allowed to keep and train on the message.
      const open = allowTraining && model.endsWith(':free');
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        const res = await fetchImpl(ENDPOINT, {
          method: 'POST',
          signal: ctl.signal,
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            temperature: 0,
            provider: open ? { data_collection: 'allow' } : { data_collection: 'deny', ...(zdr ? { zdr: true } : {}) },
            messages: [
              { role: 'system', content: systemPrompt({ setKeys, now, hasDraft, step }) },
              { role: 'user', content: String(text).slice(0, 500) },
            ],
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json();
        return parseIntent(body?.choices?.[0]?.message?.content, setKeys);
      } catch (err) {
        lastErr = `${model}: ${err.name === 'AbortError' ? 'timed out' : err.message}`;
        log(`[PLANNING] AI failed (${lastErr})`);
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error(lastErr);
  };
}

module.exports = { createPlanningAi, parseIntent };
