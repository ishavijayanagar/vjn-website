'use strict';

/**
 * WhatsApp Web can stop answering without ever raising an error: every call just
 * times out, no 'disconnected' event fires, and the link stays "connected" for
 * weeks. This watches for that (and for a start-up that never finishes) and
 * recovers: first by restarting the browser, then by restarting the process.
 */

const DEFAULTS = {
  probeTimeoutMs: 60 * 1000, // a busy Pi can be slow to answer
  maxProbeFailures: 5, // in a row, one per check
  maxStuckMs: 15 * 60 * 1000, // neither connected nor waiting for the user to link
  maxRecoveries: 2, // in-process restarts without a healthy check before escalating
};

function createHealthMonitor({ getState, probe, recover, escalate, log = () => {}, now = Date.now, ...options }) {
  const cfg = { ...DEFAULTS, ...options };
  let failures = 0;
  let recoveries = 0;
  let stuckSince = null;
  let running = false;

  function withTimeout(promise) {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('health probe timeout')), cfg.probeTimeoutMs); }),
    ]).finally(() => clearTimeout(timer));
  }

  async function act(reason) {
    failures = 0;
    stuckSince = null;
    if (recoveries >= cfg.maxRecoveries) {
      recoveries = 0;
      log(`[HEALTH] still unhealthy after ${cfg.maxRecoveries} browser restarts (${reason})`);
      await escalate(reason);
      return;
    }
    recoveries += 1;
    log(`[HEALTH] restarting the WhatsApp browser (${reason}, ${recoveries}/${cfg.maxRecoveries})`);
    await recover(reason);
  }

  async function check() {
    if (running) return;
    running = true;
    try {
      const state = getState();
      if (state === 'connected') {
        stuckSince = null;
        try {
          await withTimeout(Promise.resolve().then(probe));
          failures = 0;
          recoveries = 0;
        } catch (err) {
          if (getState() !== 'connected') return; // something else is already handling it
          failures += 1;
          log(`[HEALTH] WhatsApp not answering (${failures}/${cfg.maxProbeFailures}): ${err.message}`);
          if (failures >= cfg.maxProbeFailures) await act('unresponsive');
        }
      } else if (state === 'pairing') {
        // Waiting for someone to scan or enter a code — restarting would not help.
        failures = 0;
        stuckSince = null;
      } else {
        failures = 0;
        if (stuckSince === null) stuckSince = now();
        else if (now() - stuckSince >= cfg.maxStuckMs) await act(`stuck_${state}`);
      }
    } finally {
      running = false;
    }
  }

  return { check };
}

module.exports = { createHealthMonitor, DEFAULTS };
