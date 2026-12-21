'use strict';

const assert = require('assert');
const { createHealthMonitor } = require('../wa-health');

(async () => {
  let state = 'connected';
  let mode = 'ok';
  let clock = 0;
  const recovered = [];
  const escalated = [];
  const monitor = createHealthMonitor({
    getState: () => state,
    probe: () => {
      if (mode === 'hang') return new Promise(() => {});
      if (mode === 'throw') throw new Error('boom');
      return Promise.resolve();
    },
    recover: async (r) => { recovered.push(r); },
    escalate: async (r) => { escalated.push(r); },
    now: () => clock,
    probeTimeoutMs: 5,
    maxProbeFailures: 3,
    maxStuckMs: 1000,
    maxRecoveries: 2,
  });
  const check = async (n = 1) => { for (let i = 0; i < n; i++) await monitor.check(); };

  // A success in between resets the count.
  mode = 'hang'; await check(2);
  mode = 'ok'; await check();
  mode = 'hang'; await check(2);
  assert.deepStrictEqual(recovered, []);
  await check();
  assert.deepStrictEqual(recovered, ['unresponsive']);

  // Never healthy again: second restart, then escalate.
  mode = 'throw'; await check(3);
  assert.strictEqual(recovered.length, 2);
  await check(3);
  assert.deepStrictEqual(escalated, ['unresponsive']);
  assert.strictEqual(recovered.length, 2);

  // Waiting to be linked is never restarted.
  state = 'pairing'; await check(); clock += 10000; await check();
  assert.strictEqual(recovered.length, 2);

  // Start-up that never finishes, even when the state flips between retries.
  state = 'connecting'; await check();
  clock += 600; state = 'disconnected'; await check();
  assert.strictEqual(recovered.length, 2);
  clock += 600; await check();
  assert.strictEqual(recovered[2], 'stuck_disconnected');

  console.log('wa-health.test.js: ok');
})().catch((err) => { console.error(err); process.exit(1); });
