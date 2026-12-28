'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { quip, refreshQuips, BUILT_IN } = require('../quips');

const reply = (content) => async () => ({ ok: true, json: async () => ({ choices: [{ message: { content } }] }) });

test('built-in lines until the model writes some, and after it fails', async () => {
  assert.ok(BUILT_IN.done.includes(quip('done')));
  assert.strictEqual(await refreshQuips({ apiKey: 'k', models: 'm', fetchImpl: async () => ({ ok: false, status: 429 }) }), false);
  assert.ok(BUILT_IN.done.includes(quip('done')));
  assert.strictEqual(await refreshQuips({ apiKey: 'k', models: 'm', fetchImpl: reply('{"done":["@all *slay* bestie ✨"]}') }), true);
  assert.strictEqual(quip('done'), 'all slay bestie ✨');
  assert.ok(BUILT_IN.set.includes(quip('set')));
});
