/**
 * Reach — how far each WhatsApp post travelled (admin-promotions.html).
 *
 * Reads /reach/* from the Sandesha server. Numbers are counts only: delivered
 * to, read by, replies and reactions. Read is a floor — people who turned off
 * read receipts are never counted as readers.
 */
import { api, getApiBase, getToken, escapeHtml } from '../api.js';
import { ensureSandeshaAuth } from '../auth-bridge.js';

const RANGE_KEY = 'promo_reach_range';
const RANGES = [7, 30, 90];
const VIA_LABEL = {
  scheduled: 'Scheduled',
  manual: 'Sent now',
  bulk: 'Bulk send',
  broadcast: 'Broadcast',
  bot: 'From WhatsApp',
  'planning-group': 'From planning group',
  api: 'Sent',
};
/** Cumulative readers at these points since sending (hours). */
const READ_STEPS = [
  [1, 'Within 1 hour'],
  [6, 'Within 6 hours'],
  [24, 'Within 1 day'],
  [72, 'Within 3 days'],
  [168, 'Within 7 days'],
];

let host = null;
let range = loadRange();
let view = { name: 'list' };
let loadToken = 0;
let shown = [];
const thumbCache = new Map();

function loadRange() {
  try {
    const n = Number(localStorage.getItem(RANGE_KEY));
    if (RANGES.includes(n)) return n;
  } catch { /* ignore */ }
  return 30;
}

function saveRange(n) {
  try { localStorage.setItem(RANGE_KEY, String(n)); } catch { /* ignore */ }
}

/* ---------- formatting ---------- */

const nf = new Intl.NumberFormat('en-IN');
const num = (n) => nf.format(Math.round(Number(n) || 0));

function pct(part, whole) {
  if (!whole) return null;
  return Math.round((part / whole) * 100);
}

function pctText(part, whole) {
  const p = pct(part, whole);
  return p == null ? '' : `${p}%`;
}

function dayLabel(ms, withYear = false) {
  return new Date(ms).toLocaleDateString('en-IN', {
    weekday: 'short', day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}),
    timeZone: 'Asia/Kolkata',
  });
}

function timeLabel(ms) {
  return new Date(ms).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
}

function ago(ms) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hr ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? '' : 's'} ago`;
}

function untilText(ms) {
  const m = Math.max(1, Math.round((ms - Date.now()) / 60000));
  if (m < 60) return `in ${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `in ${h} hr`;
  const d = Math.round(h / 24);
  return `in ${d} day${d === 1 ? '' : 's'}`;
}

/** WhatsApp's *bold*, _italic_ and ~strike~, on already-escaped text. */
function waFormat(escaped) {
  return escaped
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s.,!?:;)]|$)/g, '$1<strong>$2</strong>')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s.,!?:;)]|$)/g, '$1<em>$2</em>')
    .replace(/(^|[\s(])~([^~\n]+)~(?=[\s.,!?:;)]|$)/g, '$1<s>$2</s>');
}

function postTitle(p) {
  const line = String(p.text || '').split('\n').map((l) => l.trim()).find(Boolean);
  if (line) return line.replace(/[*_~]/g, '');
  return p.kind === 'media' ? 'Picture post' : 'Message';
}

/* ---------- thumbnails (bearer-protected, so fetched as blobs) ---------- */

async function thumbUrl(name) {
  if (!name) return '';
  if (thumbCache.has(name)) return thumbCache.get(name);
  const p = (async () => {
    const t = getToken();
    const res = await fetch(`${getApiBase()}/reach/media/${encodeURIComponent(name)}`, {
      headers: t ? { Authorization: `Bearer ${t}` } : {},
    });
    if (!res.ok) throw new Error(String(res.status));
    return URL.createObjectURL(await res.blob());
  })().catch(() => '');
  thumbCache.set(name, p);
  return p;
}

function hydrateThumbs(root) {
  root.querySelectorAll('[data-thumb]').forEach(async (el) => {
    const url = await thumbUrl(el.dataset.thumb);
    if (url && el.isConnected) {
      el.style.backgroundImage = `url("${url}")`;
      el.classList.add('has-img');
    }
  });
}

/* ---------- pieces ---------- */

function skeleton() {
  return `<div class="rc" aria-busy="true" aria-label="Loading reach">
    ${'<div class="rc-card"><div class="sk md"></div><div class="sk"></div></div>'.repeat(4)}
  </div>`;
}

function rangeControl() {
  return `<div class="rc-seg" role="radiogroup" aria-label="Time range">
    ${RANGES.map((n) => `<button type="button" role="radio" aria-checked="${n === range}" data-range="${n}" class="${n === range ? 'on' : ''}">${n} days</button>`).join('')}
  </div>`;
}

/**
 * Reached of audience as the bar; read sits inside it, since everyone who read
 * it was reached. Text alongside carries the numbers — colour is never alone.
 */
function reachBar(audience, delivered, read) {
  const whole = Math.max(audience, delivered, 1);
  const d = Math.min(100, (delivered / whole) * 100);
  const r = Math.min(d, (read / whole) * 100);
  return `<div class="rc-bar" aria-hidden="true">
    <span class="rc-bar-reach" style="width:${d.toFixed(1)}%"></span>
    <span class="rc-bar-read" style="width:${r.toFixed(1)}%"></span>
  </div>`;
}

function legend() {
  return `<div class="rc-legend">
    <span><i class="sw sw-read"></i>Read</span>
    <span><i class="sw sw-reach"></i>Reached, not read yet</span>
  </div>`;
}

function summaryLine(t) {
  const item = (v, k) => `<div><b>${v}</b><span>${k}</span></div>`;
  return `<div class="rc-sum">
    ${item(num(t.posts), t.posts === 1 ? 'message' : 'messages')}
    ${item(num(t.delivered), 'reached')}
    ${item(t.audience ? pctText(t.read, t.audience) : num(t.read), 'read')}
  </div>`;
}

function relativeDay(ms) {
  const label = dayLabel(ms);
  if (label === dayLabel(Date.now())) return 'Today';
  if (label === dayLabel(Date.now() - 86400000)) return 'Yesterday';
  return label;
}

function postRow(p) {
  const share = p.noInfo ? null : pct(p.read, p.audience);
  return `<button type="button" class="rc-row" data-post="${escapeHtml(p.post)}">
    <span class="rc-row-text">
      <span class="rc-row-title">${escapeHtml(postTitle(p))}</span>
      <span class="rc-row-meta">${timeLabel(p.sentAt)} · ${p.groups} ${p.groups === 1 ? 'chat' : 'chats'}${p.status === 'measuring' ? ' · <span class="rc-live">Counting</span>' : ''}</span>
    </span>
    <span class="rc-row-num">${share == null ? '<b>—</b>' : `<b>${share}%</b><span>read</span>`}</span>
    <svg class="rc-row-go" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
  </button>`;
}

function postsByDay(posts) {
  let html = '';
  let day = '';
  for (const p of posts) {
    const label = relativeDay(p.sentAt);
    if (label !== day) {
      if (day) html += '</div>';
      day = label;
      html += `<h3 class="rc-day">${label}</h3><div class="rc-list">`;
    }
    html += postRow(p);
  }
  return day ? `${html}</div>` : '';
}

/* ---------- views ---------- */

async function renderList() {
  const my = ++loadToken;
  // A background refresh keeps the list on screen instead of flashing.
  if (!host.querySelector('.rc-sum')) host.innerHTML = skeleton();
  let s;
  let list;
  try {
    await ensureSandeshaAuth();
    [s, list] = await Promise.all([
      api(`/reach/summary?range=${range}`),
      api(`/reach/posts?range=${range}&limit=30`),
    ]);
  } catch (err) {
    if (my !== loadToken) return;
    host.innerHTML = errorState(err);
    return;
  }
  if (my !== loadToken) return;
  shown = list.posts;
  paintList(s.totals, list.more);
}

function paintList(totals, more) {
  host.innerHTML = `<div class="rc">
    ${rangeControl()}
    ${shown.length
      ? `${summaryLine(totals)}
         ${postsByDay(shown)}
         ${more ? '<button type="button" class="rc-more" data-more>Show older messages</button>' : ''}`
      : `<div class="rc-empty"><h3>No messages in the last ${range} days</h3></div>`}
  </div>`;
  bindTop();
  bindPosts(host);
  host.querySelector('[data-more]')?.addEventListener('click', (ev) => loadMore(ev.currentTarget, totals));
}

async function loadMore(btn, totals) {
  btn.disabled = true;
  btn.textContent = 'Loading…';
  try {
    const list = await api(`/reach/posts?range=${range}&limit=30&before=${shown[shown.length - 1].sentAt}`);
    shown = shown.concat(list.posts);
    const top = host.scrollTop;
    paintList(totals, list.more && list.posts.length > 0);
    host.scrollTop = top;
  } catch {
    btn.disabled = false;
    btn.textContent = 'Couldn’t load — try again';
  }
}

function bindTop() {
  host.querySelectorAll('[data-range]').forEach((b) => {
    b.addEventListener('click', () => {
      const n = Number(b.dataset.range);
      if (n === range) return;
      range = n;
      saveRange(n);
      renderList();
    });
  });
}

function bindPosts(root) {
  root.querySelectorAll('[data-post]').forEach((b) => {
    b.addEventListener('click', () => openPost(b.dataset.post));
  });
}

async function openPost(key) {
  const refresh = view.key === key && !!host.querySelector('.rc-hero');
  view = { name: 'post', key };
  const my = ++loadToken;
  if (!refresh) {
    host.innerHTML = `<div class="rc">${backBar()}<div class="rc-card"><div class="sk"></div><div class="sk lg"></div><div class="sk md"></div></div></div>`;
    host.scrollTop = 0;
    bindBack();
  }
  let p;
  try {
    p = await api(`/reach/post?key=${encodeURIComponent(key)}`);
  } catch (err) {
    if (my !== loadToken) return;
    host.innerHTML = `<div class="rc">${backBar()}${errorState(err)}</div>`;
    bindBack();
    return;
  }
  if (my !== loadToken) return;
  host.innerHTML = postDetail(p);
  bindBack();
  hydrateThumbs(host);
}

function backBar() {
  return `<button type="button" class="rc-back" data-back>
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>
    All messages
  </button>`;
}

function bindBack() {
  host.querySelector('[data-back]')?.addEventListener('click', () => {
    view = { name: 'list' };
    renderList();
  });
}

function postDetail(p) {
  const via = VIA_LABEL[p.via] || 'Sent';
  const text = String(p.text || '').trim();
  const statusLine = p.status === 'measuring'
    ? `Still counting${p.nextCheckAt ? ` · next update ${untilText(p.nextCheckAt)}` : ''}`
    : 'Final numbers';


  const totalReaders = p.curve?.[p.curve.length - 1] || 0;
  const elapsedH = (Date.now() - p.sentAt) / 3600000;
  const steps = READ_STEPS.map(([h, label]) => {
    // curve[i] = readers within i+1 hours; the last slot also holds late/undated reads.
    const n = p.curve?.[h >= 168 ? p.curve.length - 1 : h - 1] || 0;
    const future = elapsedH < h;
    return { label, n, future };
  });
  const speed = totalReaders ? `<div class="rc-card">
      <div class="rc-card-head"><h3 class="rc-h">How fast people read it</h3></div>
      <ul class="rc-steps">
        ${steps.map((s) => `<li class="${s.future ? 'is-future' : ''}">
          <span class="rc-step-k">${s.label}</span>
          <span class="rc-step-bar" aria-hidden="true"><span style="width:${((s.n / totalReaders) * 100).toFixed(1)}%"></span></span>
          <span class="rc-step-v">${s.future && !s.n ? '—' : num(s.n)}</span>
        </li>`).join('')}
      </ul>
      ${(() => {
        const first = steps.find((s) => s.n >= totalReaders / 2);
        return first ? `<p class="rc-card-foot">Half of the readers had opened it <strong>${first.label.toLowerCase()}</strong>.</p>` : '';
      })()}
    </div>` : '';

  const groups = p.groupRows.map((g) => `<li>
      <div class="rc-g-row">
        <span class="rc-g-name">${escapeHtml(g.name || (g.isGroup ? 'Group' : 'Chat'))}</span>
        <span class="rc-g-pct">${g.infoMissing ? '—' : pctText(g.read, g.audience) || '—'}</span>
      </div>
      ${g.infoMissing ? '' : reachBar(g.audience, g.delivered, g.read)}
      <span class="rc-g-sub">${g.infoMissing
        ? 'WhatsApp didn’t share numbers for this chat'
        : `${num(g.delivered)} reached${g.audience ? ` of ${num(g.audience)}` : ''} · ${num(g.read)}+ read${g.replies ? ` · 💬 ${num(g.replies)}` : ''}${g.reactions ? ` · ${num(g.reactions)} reactions` : ''}`}</span>
    </li>`).join('');

  const replies = p.replySamples?.length ? `<div class="rc-card">
      <h3 class="rc-h">Latest replies</h3>
      <ul class="rc-replies">
        ${p.replySamples.map((r) => `<li><p>${escapeHtml(r.text)}</p><span>${escapeHtml(r.group || '')}${r.group ? ' · ' : ''}${ago(r.at)}</span></li>`).join('')}
      </ul>
    </div>` : '';

  const reactions = p.reactionList?.length ? `<div class="rc-reacts" aria-label="Reactions">
      ${p.reactionList.map(([e, n]) => `<span class="rc-react"><span class="rc-react-e">${escapeHtml(e)}</span>${num(n)}</span>`).join('')}
    </div>` : '';

  return `<div class="rc">
    ${backBar()}
    <div class="rc-card rc-hero">
      ${p.thumb ? `<span class="rc-hero-img" data-thumb="${escapeHtml(p.thumb)}" role="img" aria-label="Picture sent with this post"></span>` : ''}
      <p class="rc-post-meta">${dayLabel(p.sentAt, true)}, ${timeLabel(p.sentAt)} · ${via}${p.actor ? ` by ${escapeHtml(p.actor)}` : ''}</p>
      ${text ? `<p class="rc-hero-text">${waFormat(escapeHtml(text))}</p>` : `<p class="rc-hero-text muted">${p.kind === 'media' ? 'Picture with no caption' : 'Message'}</p>`}
      <p class="rc-status ${p.status === 'measuring' ? 'is-live' : ''}">${statusLine}${p.lastCheckedAt ? ` · checked ${ago(p.lastCheckedAt)}` : ''}</p>
    </div>
    <div class="rc-card">
      <div class="rc-sum flat">
        <div><b>${num(p.delivered)}</b><span>reached</span></div>
        <div><b>${num(p.read)}</b><span>read</span></div>
        <div><b>${num(p.replies + p.reactions)}</b><span>responses</span></div>
      </div>
      ${reachBar(p.audience, p.delivered, p.read)}
      <p class="rc-card-foot">${p.audience ? `${pctText(p.read, p.audience)} of ${num(p.audience)} members read it, in ${num(p.groups)} ${p.groups === 1 ? 'chat' : 'chats'}. ` : ''}People with read receipts off are not counted.</p>
    </div>
    ${reactions}
    ${speed}
    <div class="rc-card">
      <div class="rc-card-head"><h3 class="rc-h">By group</h3>${legend()}</div>
      <ol class="rc-groups">${groups}</ol>
    </div>
    ${replies}
  </div>`;
}

function errorState(err) {
  const msg = String(err?.message || '');
  const offline = /reach server|fetch|network/i.test(msg);
  return `<div class="rc-empty">
    <div class="rc-empty-ic" aria-hidden="true">${offline ? '📡' : '⚠️'}</div>
    <h3>${offline ? 'Can’t reach Sandesha' : 'Couldn’t load reach'}</h3>
    <p>${offline ? 'The Sandesha server isn’t answering. Check that it’s running, then try again.' : escapeHtml(msg || 'Something went wrong.')}</p>
    <button type="button" class="rc-retry" data-retry>Try again</button>
  </div>`;
}

/** Called each time the Reach tab opens. */
export function renderPromoReach(el) {
  if (host !== el) {
    host = el;
    host.addEventListener('click', (e) => {
      if (!e.target.closest('[data-retry]')) return;
      if (view.name === 'post') openPost(view.key);
      else renderList();
    });
  }
  if (view.name === 'post') openPost(view.key);
  else renderList();
}
