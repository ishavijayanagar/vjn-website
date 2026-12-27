/**
 * Promotions → Settings → Planning group (@sandesha send wizard).
 */
import { api, escapeHtml, escapeAttr } from '../api.js';
import { getState, ensureGroups, subscribe } from '../store.js?v=34';
import { toast } from '../toast.js';

let host = null;
let config = null;
let pickingGroup = false;
let groupQuery = '';
let saving = false;
let dirty = false;
let unsub = null;
let open = false;

function render() {
  if (!host) return;
  if (pickingGroup) {
    renderGroupPicker();
    return;
  }
  const loaded = config !== null;
  if (!loaded) {
    host.innerHTML = `
      <details class="ios-block set-sec promo-planning" aria-busy="true" ${open ? 'open' : ''}>
        <summary class="ios-caption"><span>Planning group</span></summary>
        <div class="ios-group">
          <div class="ios-row set-row set-state"><span class="set-spin" aria-hidden="true"></span><span class="set-row-text"><b>Loading…</b></span></div>
        </div>
      </details>`;
    bindToggle();
    return;
  }

  const chosen = config.groupName || config.groupJid;
  const admins = config.operators || [];

  host.innerHTML = `
    <details class="ios-block set-sec promo-planning" ${open ? 'open' : ''}>
      <summary class="ios-caption"><span>Planning group</span></summary>
      <div class="plan-body">
        <p class="set-hint">Msg admins can send posts from this group by replying with @sandesha.</p>

        <span class="plan-label">WhatsApp group</span>
        <button type="button" class="set-item plan-group" id="planGroupPick">
          <span class="set-tile" aria-hidden="true">${escapeHtml(chosen ? String(chosen).charAt(0).toUpperCase() : '+')}</span>
          <span class="set-item-text"><b>${escapeHtml(chosen || 'No group chosen')}</b></span>
          <span class="set-item-edit">${chosen ? 'Change' : 'Choose'}</span>
        </button>

        <span class="plan-label">Msg admins</span>
        ${admins.map((phone, i) => `
          <div class="plan-admin">
            <span>${escapeHtml(prettyPhone(phone))}</span>
            <button type="button" data-remove="${i}" aria-label="Remove ${escapeAttr(prettyPhone(phone))}">Remove</button>
          </div>`).join('')}
        <div class="plan-add">
          <input type="tel" id="planPhone" inputmode="tel" autocomplete="off" placeholder="Phone number" aria-label="Msg admin phone number"/>
          <button type="button" id="planAdd">Add</button>
        </div>

        <button type="button" class="plan-save" id="planSave" ${saving || !dirty ? 'disabled' : ''}>${saving ? 'Saving…' : 'Save'}</button>
      </div>
    </details>`;
  bindToggle();

  host.querySelector('#planGroupPick')?.addEventListener('click', () => {
    groupQuery = '';
    pickingGroup = true;
    ensureGroups().finally(render);
  });
  host.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      config = { ...config, operators: admins.filter((_, i) => i !== Number(btn.dataset.remove)) };
      dirty = true;
      render();
    });
  });
  const input = host.querySelector('#planPhone');
  // A typed number that was not "Added" still counts, so Save is offered at once.
  input?.addEventListener('input', () => {
    host.querySelector('#planSave').disabled = !dirty && !input.value.trim();
  });
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); if (addTyped()) render(); }
  });
  host.querySelector('#planAdd')?.addEventListener('click', () => { if (addTyped()) render(); });
  host.querySelector('#planSave')?.addEventListener('click', save);
}

function prettyPhone(digits) {
  const d = String(digits);
  const m = d.match(/^(91)?(\d{5})(\d{5})$/);
  return m ? `+91 ${m[2]} ${m[3]}` : `+${d}`;
}

/** Move the typed number into the list. False (with a toast) if it is not a phone number. */
function addTyped() {
  const raw = host.querySelector('#planPhone')?.value.trim();
  if (!raw) return false;
  let digits = raw.replace(/\D/g, '');
  if (digits.length === 10) digits = `91${digits}`;
  if (digits.length < 11 || digits.length > 15) {
    toast('Enter a 10-digit phone number', 'err');
    return false;
  }
  if (!config.operators.includes(digits)) config = { ...config, operators: [...config.operators, digits] };
  dirty = true;
  return true;
}

function pickerGroups() {
  const q = groupQuery.trim().toLowerCase();
  return (getState().groups || [])
    .filter((g) => g?.jid && g.jid.endsWith('@g.us'))
    .filter((g) => !q || String(g.name || '').toLowerCase().includes(q))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

function pickerListHtml() {
  const shown = pickerGroups();
  return shown.length
    ? shown.map((g) => `
          <button type="button" class="ios-row-btn set-pick-row plan-group-opt" data-jid="${escapeAttr(g.jid)}" data-name="${escapeAttr(g.name || g.jid)}">
            <span>${escapeHtml(g.name || g.jid)}</span>
            ${g.participants ? `<small>${escapeHtml(String(g.participants))}</small>` : ''}
          </button>`).join('')
    : '<p class="ios-foot">No groups match.</p>';
}

function renderGroupPicker() {
  host.innerHTML = `
    <details class="ios-block set-sec promo-planning" open>
      <summary class="ios-caption"><span>Planning group</span></summary>
      <div class="set-edit-head">
        <button type="button" class="set-back" id="planGroupBack" aria-label="Back">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><polyline points="15 6 9 12 15 18"/></svg>
          Back
        </button>
      </div>
      <div class="ios-group set-fields">
        <label class="set-field">
          <span>Search</span>
          <input type="search" id="planGroupSearch" value="${escapeAttr(groupQuery)}" placeholder="Search groups" autocomplete="off"/>
        </label>
      </div>
      <div class="ios-group set-pick" id="planGroupList">${pickerListHtml()}</div>
    </details>`;

  host.querySelector('#planGroupBack')?.addEventListener('click', () => {
    pickingGroup = false;
    render();
  });
  // Only the list is swapped as you type, so the field keeps focus.
  host.querySelector('#planGroupSearch')?.addEventListener('input', (e) => {
    groupQuery = e.target.value;
    host.querySelector('#planGroupList').innerHTML = pickerListHtml();
  });
  host.querySelector('#planGroupList')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.plan-group-opt');
    if (!btn) return;
    config = { ...config, groupJid: btn.dataset.jid, groupName: btn.dataset.name };
    dirty = true;
    pickingGroup = false;
    render();
  });
}

function bindToggle() {
  host.querySelector('details')?.addEventListener('toggle', (e) => { open = e.target.open; });
}

async function loadConfig() {
  try {
    config = await api('/planning-config');
  } catch (err) {
    config = { groupJid: '', groupName: '', operators: [], enabled: false, source: 'env' };
    toast(err?.message || 'Could not load planning settings', 'err');
  }
  dirty = false;
  render();
}

async function save() {
  if (saving || !config) return;
  if (host.querySelector('#planPhone')?.value.trim() && !addTyped()) return;
  const operators = config.operators || [];
  if (!config.groupJid) {
    toast('Choose a WhatsApp group', 'err');
    return;
  }
  if (!operators.length) {
    toast('Add at least one Msg admin phone', 'err');
    return;
  }
  saving = true;
  render();
  try {
    config = await api('/planning-config', {
      method: 'POST',
      body: JSON.stringify({
        groupJid: config.groupJid,
        groupName: config.groupName,
        operators,
      }),
    });
    dirty = false;
    toast('Planning group saved', 'ok');
  } catch (err) {
    toast(err?.message || 'Save failed', 'err');
  } finally {
    saving = false;
    render();
  }
}

export function renderPromoPlanningSettings(el) {
  if (el) host = el;
  if (!host) return;
  if (!unsub) {
    unsub = subscribe(() => {
      const list = host && pickingGroup ? host.querySelector('#planGroupList') : null;
      if (list) list.innerHTML = pickerListHtml();
    });
  }
  loadConfig();
}

export function unmountPromoPlanningSettings() {
  if (unsub) {
    unsub();
    unsub = null;
  }
  host = null;
  pickingGroup = false;
}
