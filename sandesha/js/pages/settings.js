import { escapeHtml, api } from '../api.js';
import { getState, refreshCore, refreshAiStatus } from '../store.js';
import { doLogout } from '../auth.js';
import { openAi } from './ai.js';
import { openStatus } from './home.js';
import { openHelp } from './help.js';
import { canPromptInstall, promptInstall } from '../pwa.js';
import { describeWhatsAppStatus } from '../wa-status.js';
import { renderApiSettings } from '../api-settings.js';
import { clearSandeshaSession, isAdminRole } from '../auth-bridge.js';
import { loadQuietHours, saveQuietHours, currentQuiet, hourLabel } from '../quiet-hours.js?v=1';
import { toast } from '../toast.js';
import { supported as pushSupported, state as pushState, enable as pushEnable, disable as pushDisable, sendTest as pushTest } from '../push.js';

function host() {
  return document.getElementById('sub-settings') || document.getElementById('page-settings');
}

const TOOL_ICONS = {
  ai: `<svg viewBox="0 0 24 24"><path d="M12 2a2 2 0 0 1 2 2c0 .74-.4 1.39-1 1.73V7h1a7 7 0 0 1 7 7h1a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-1v1a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-1H2a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1h1a7 7 0 0 1 7-7h1V5.73c-.6-.34-1-.99-1-1.73a2 2 0 0 1 2-2z"/><circle cx="9" cy="14" r="1"/><circle cx="15" cy="14" r="1"/></svg>`,
  status: `<svg viewBox="0 0 24 24"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>`,
  help: `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`,
};

export function renderSettings() {
  const container = host();
  if (!container) return;
  const { health, groups, aiAvailable } = getState();
  const st = describeWhatsAppStatus(health, { groups: groups.length });

  const items = [
    ...(aiAvailable ? [{ id: 'ai', label: 'AI chat', sub: 'ZeroClaw assistant' }] : []),
    { id: 'status', label: 'Connection status', sub: 'Link state and diagnostics' },
    { id: 'help', label: 'Help', sub: 'Command reference' },
  ];

  const isOnline = st.dot === 'online';
  const isOffline = st.dot === 'offline';
  const waIconClass = isOnline ? 'online' : isOffline ? 'offline' : 'unknown';

  container.innerHTML = `
    <div class="wa-status-card">
      <div class="wa-status-icon ${waIconClass}">
        <svg viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" width="24" height="24">
          <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>
        </svg>
        ${isOnline ? '<span class="wa-pulse"></span>' : ''}
      </div>
      <div class="wa-status-info">
        <div class="wa-status-line">${escapeHtml(st.line)}</div>
        <div class="wa-status-sub">${escapeHtml(st.sub)}</div>
        ${health?.commandsGroupName ? `<div class="wa-status-sub" style="margin-top:4px">Commands: ${escapeHtml(health.commandsGroupName)}</div>` : ''}
      </div>
    </div>
    ${st.showPairHelp && st.pairHelp ? `<p class="hint" style="margin:0 0 12px">${escapeHtml(st.pairHelp)}</p>` : ''}
    ${st.showPairHelp && health?.whatsapp?.pairingCode ? `<div class="wa-pairing-code">${escapeHtml(health.whatsapp.pairingCode)}</div>` : ''}

    <div class="list-group" style="margin-top:14px">
      ${items.map((item) => `
        <button type="button" class="list-row" data-item="${escapeHtml(item.id)}">
          <div class="tool-tile-icon" aria-hidden="true">${TOOL_ICONS[item.id] || ''}</div>
          <div class="row-main">
            <div class="row-title">${escapeHtml(item.label)}</div>
            <div class="row-sub">${escapeHtml(item.sub)}</div>
          </div>
          <span class="chevron">›</span>
        </button>`).join('')}
    </div>

    <div class="settings-footer-card" id="notif-card">
      <h3>Notifications</h3>
      <p class="hint" style="margin:0 0 12px">Get a heads-up ~15 min before scheduled sends, and the result after any job runs — even with the app closed.</p>
      <div class="btn-row">
        <button type="button" class="btn" id="notif-toggle">Loading…</button>
        <button type="button" class="btn secondary" id="notif-test" hidden>Send test</button>
      </div>
      <p class="hint" id="notif-note" style="margin:8px 0 0"></p>
    </div>

    ${isAdminRole() ? `
    <div class="settings-footer-card" id="quiet-card">
      <h3>Quiet hours</h3>
      <div style="display:grid;grid-template-columns:auto 1fr;gap:10px 12px;align-items:center;margin-bottom:12px">
        <label for="qh-start">No sends from</label>
        <select id="qh-start" class="ios-input" style="min-height:44px"></select>
        <label for="qh-end">Until</label>
        <select id="qh-end" class="ios-input" style="min-height:44px"></select>
      </div>
      <label style="display:flex;gap:8px;align-items:center;margin-bottom:12px">
        <input type="checkbox" id="qh-off"> Send at any hour
      </label>
      <div class="btn-row"><button type="button" class="btn" id="qh-save">Save</button></div>
      <p class="hint" id="qh-note" style="margin:8px 0 0"></p>
    </div>` : ''}

    ${isAdminRole() ? `
    <div class="settings-footer-card" id="ai-card">
      <h3>AI photo reading</h3>
      <p class="hint" style="margin:0 0 12px" id="ai-note">Loading…</p>
      <div class="btn-row"><button type="button" class="btn" id="ai-toggle" disabled>…</button></div>
    </div>` : ''}

    <div id="settings-api-host"></div>

    ${canPromptInstall() ? `
    <div class="settings-footer-card">
      <h3>App</h3>
      <p class="hint" style="margin:0 0 12px">Install on your home screen for full-screen use.</p>
      <button type="button" class="btn secondary" id="settings-install">Install app</button>
    </div>` : ''}
    <div class="settings-footer-card">
      <h3>Account</h3>
      <button type="button" class="btn danger" id="settings-logout">Log out</button>
    </div>`;

  const handlers = { ai: openAi, status: openStatus, help: openHelp };
  container.querySelectorAll('[data-item]').forEach((tile) => {
    tile.addEventListener('click', () => {
      const fn = handlers[tile.dataset.item];
      if (fn) fn();
    });
  });

  container.querySelector('.wa-status-card')?.addEventListener('click', () => openStatus());
  wireNotifications(container);
  wireQuietHours(container);
  wirePhotoAi(container);
  container.querySelector('#settings-install')?.addEventListener('click', async () => {
    await promptInstall();
  });
  container.querySelector('#settings-logout')?.addEventListener('click', () => doLogout());

  const apiHost = container.querySelector('#settings-api-host');
  if (apiHost) {
    renderApiSettings(apiHost, {
      onSaved: async () => {
        clearSandeshaSession();
        await refreshCore(false);
        await refreshAiStatus();
        renderSettings();
      },
    });
  }
}

async function wirePhotoAi(container) {
  const card = container.querySelector('#ai-card');
  if (!card) return;
  const note = card.querySelector('#ai-note');
  const btn = card.querySelector('#ai-toggle');
  let on = false;
  function paint(c) {
    on = !!c.aiEnabled;
    btn.disabled = !c.aiConfigured;
    btn.textContent = on ? 'Switch off' : 'Switch on';
    note.textContent = !c.aiConfigured
      ? 'Not set up yet. Add the OpenRouter key and model to the server .env, then restart.'
      : on ? 'On. Volunteers\u2019 desks can read a list from a photo.' : 'Off. Pasted and uploaded lists still work.';
  }
  try { paint(await api('/vol-interests/ai')); } catch { note.textContent = 'Could not load this setting.'; return; }
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try { paint(await api('/vol-interests/ai', { method: 'POST', body: JSON.stringify({ enabled: !on }) })); toast(on ? 'Photo reading is on' : 'Photo reading is off', 'ok'); }
    catch (err) { toast(err.message || 'Could not save', 'err'); btn.disabled = false; }
  });
}

async function wireQuietHours(container) {
  const card = container.querySelector('#quiet-card');
  if (!card) return;
  const startEl = card.querySelector('#qh-start');
  const endEl = card.querySelector('#qh-end');
  const offEl = card.querySelector('#qh-off');
  const saveBtn = card.querySelector('#qh-save');
  const note = card.querySelector('#qh-note');
  const options = Array.from({ length: 24 }, (_, h) => `<option value="${h}">${hourLabel(h)}</option>`).join('');
  startEl.innerHTML = options;
  endEl.innerHTML = options;

  function paint(q) {
    const off = q.start === q.end;
    offEl.checked = off;
    startEl.value = String(off ? 22 : q.start);
    endEl.value = String(off ? 8 : q.end);
    startEl.disabled = off;
    endEl.disabled = off;
  }
  paint(await loadQuietHours());
  offEl.addEventListener('change', () => {
    startEl.disabled = offEl.checked;
    endEl.disabled = offEl.checked;
  });
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    note.textContent = '';
    try {
      const start = offEl.checked ? 0 : Number(startEl.value);
      const end = offEl.checked ? 0 : Number(endEl.value);
      if (!offEl.checked && start === end) throw new Error('Pick two different hours, or choose "Send at any hour".');
      paint(await saveQuietHours({ start, end }));
      toast('Quiet hours saved', 'ok');
    } catch (err) {
      note.textContent = err.message || 'Could not save';
      toast(err.message || 'Could not save', 'err');
    } finally {
      saveBtn.disabled = false;
    }
  });
}

async function wireNotifications(container) {
  const card = container.querySelector('#notif-card');
  const toggle = container.querySelector('#notif-toggle');
  const testBtn = container.querySelector('#notif-test');
  const note = container.querySelector('#notif-note');
  if (!card || !toggle) return;

  if (!pushSupported()) {
    card.hidden = true;
    return;
  }

  async function paint() {
    const s = await pushState();
    toggle.disabled = false;
    testBtn.hidden = s !== 'on';
    if (s === 'denied') {
      toggle.textContent = 'Notifications blocked';
      toggle.disabled = true;
      note.textContent = 'Allow notifications for this site in your browser settings, then reopen this page.';
    } else if (s === 'on') {
      toggle.textContent = 'Turn off notifications';
      toggle.classList.add('secondary');
      note.textContent = 'On — this device will get job results and scheduled-send heads-ups.';
    } else {
      toggle.textContent = 'Turn on notifications';
      toggle.classList.remove('secondary');
      note.textContent = '';
    }
  }

  toggle.addEventListener('click', async () => {
    toggle.disabled = true;
    const s = await pushState();
    try {
      if (s === 'on') { await pushDisable(); toast('Notifications off', 'ok'); }
      else { await pushEnable(); toast('Notifications on', 'ok'); }
    } catch (err) {
      toast(err.message || 'Could not change notifications', 'err');
    }
    await paint();
  });

  testBtn.addEventListener('click', async () => {
    testBtn.disabled = true;
    try {
      const r = await pushTest();
      toast(r?.sent ? 'Test sent — check your notifications' : 'No device to notify', r?.sent ? 'ok' : 'info');
    } catch (err) {
      toast(err.message || 'Test failed', 'err');
    }
    testBtn.disabled = false;
  });

  paint();
}
