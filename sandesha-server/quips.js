'use strict';

/**
 * The light lines around the bot's replies. A text model writes a batch in the background, so no
 * reply waits for it; until one has arrived, or if it cannot, the built-in lines are used.
 * Only the list of occasions below is sent: no message, set name or anything about a person.
 */

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

const OCCASIONS = {
  confirm: 'asking for a final yes before a post is sent to WhatsApp groups',
  set: 'asking which set of groups to send to',
  when: 'asking whether to send now or later',
  quiet: 'warning that it is late night quiet hours',
  help: 'asking what the person would like to do',
  stop: 'saying a send was cancelled and nothing went out',
  done: 'celebrating that a post was sent or scheduled',
};

const BUILT_IN = {
  confirm: ['Bestie, one last vibe check before it goes. 👀', 'Flyer is dressed up and waiting for your yes. 💅', 'Not me hovering over the send button… 🫣'],
  set: ['Who is getting the tea today? ☕', 'Pick your faves, no pressure. 🫶', 'So many groups, which one is the main character? ✨'],
  when: ['Now, or are we building suspense? 🥁', 'Drop it now or let it marinate? 🍲'],
  quiet: ['Shhh, the groups are in their sleep era. 😴', 'Late night pings? Not very demure. 🌙'],
  help: ['Hiii, what are we doing today? 🫶', 'You called, pookie? I am locked in. 🔒'],
  stop: ['Poof, we never saw that. 🪄', 'Cancelled, no crumbs left. 🧹'],
  done: ['Slay, it is out in the world! 💅', 'Ate and left no crumbs. ✨', 'Main character moment for that flyer. 🌟', "Let's gooo! 🚀"],
};

const PROMPT = [
  'You write one-line openers for a WhatsApp bot used by volunteers who organise yoga and meditation programmes.',
  'Voice: playful Gen Z "pookie" talk (bestie, slay, no cap, vibe check, main character), warm, clean and respectful.',
  'No flirting, religion, politics, body talk, insults or mockery. Each line under 70 characters, with one emoji.',
  'A line never states facts, numbers, names, times or instructions.',
  `Reply with ONLY a JSON object. Each key has 6 different lines for its occasion: ${JSON.stringify(OCCASIONS)}`,
].join('\n');

let written = {};

/** Keep only short plain lines; a tag or formatting mark would change how the reply reads. */
function cleanLines(list) {
  return (Array.isArray(list) ? list : [])
    .filter((l) => typeof l === 'string')
    .map((l) => l.replace(/[@*_~`>]/g, '').replace(/\s+/g, ' ').trim())
    .filter((l) => l && l.length <= 90);
}

function quip(kind) {
  const lines = written[kind]?.length ? written[kind] : BUILT_IN[kind];
  return lines[Math.floor(Math.random() * lines.length)];
}

/** Ask the models in turn for a fresh batch. False leaves the lines already held. */
async function refreshQuips({ apiKey, models, zdr = false, allowTraining = false, fetchImpl = globalThis.fetch, log = () => {} }) {
  const list = String(models || '').split(',').map((m) => m.trim()).filter(Boolean).slice(0, 2);
  if (!apiKey) return false;
  for (const model of list) {
    try {
      const res = await fetchImpl(ENDPOINT, {
        method: 'POST',
        signal: AbortSignal.timeout(180000),
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          temperature: 1,
          reasoning: { enabled: false }, // one-liners need no thinking, which is slow
          provider: allowTraining && model.endsWith(':free') ? { data_collection: 'allow' } : { data_collection: 'deny', ...(zdr ? { zdr: true } : {}) },
          messages: [{ role: 'user', content: PROMPT }],
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = String((await res.json())?.choices?.[0]?.message?.content || '');
      const data = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      const fresh = {};
      for (const kind of Object.keys(OCCASIONS)) {
        const lines = cleanLines(data[kind]);
        if (lines.length) fresh[kind] = lines;
      }
      if (!Object.keys(fresh).length) throw new Error('no usable lines');
      written = { ...written, ...fresh };
      log(`[QUIPS] ${Object.values(fresh).flat().length} new lines from ${model}`);
      return true;
    } catch (err) {
      log(`[QUIPS] ${model}: ${err.message}`);
    }
  }
  return false;
}

/** A batch now and every six hours; after a failure, again in ten minutes. */
function startQuips(options) {
  const run = async () => {
    const ok = await refreshQuips(options).catch(() => false);
    setTimeout(run, ok ? 6 * 3600e3 : 10 * 60e3).unref();
  };
  if (options.apiKey && options.models) void run();
}

module.exports = { quip, refreshQuips, startQuips, BUILT_IN };
