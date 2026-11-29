/**
 * The console's client, part one: the toolkit every view is built with (aas docs/console-plan.md). Plain JavaScript in
 * a raw string, no dependencies. Every element is built with textContent; the only markup made from a string is this
 * file's own icon constants. Views are rebuilt as plain elements and morphed into the page, so a refresh changes only
 * what changed: nothing flashes, focus and open sections stay, and meters move instead of jumping.
 */
export const CORE = String.raw`
'use strict';
const ICONS = {
  home:'<path d="M3.5 10.2 12 3.5l8.5 6.7V19a1.5 1.5 0 0 1-1.5 1.5h-4.5v-6h-5v6H5A1.5 1.5 0 0 1 3.5 19z"/>',
  inbox:'<path d="M3.5 13h4.2l1.6 3h5.4l1.6-3h4.2"/><path d="M6 4.5h12l2.5 8.5v5.5a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5V13z"/>',
  play:'<circle cx="12" cy="12" r="8.5"/><path d="M10.2 8.6v6.8l5.3-3.4z"/>',
  layers:'<path d="m12 3.5 8.5 4.7-8.5 4.7-8.5-4.7z"/><path d="m3.5 12.4 8.5 4.7 8.5-4.7"/><path d="m3.5 16.3 8.5 4.7 8.5-4.7"/>',
  chain:'<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  machine:'<rect x="3" y="4" width="18" height="12.5" rx="2"/><path d="M8.5 20h7M12 16.5V20"/>',
  key:'<circle cx="8" cy="15.5" r="4"/><path d="m11 12.5 8.5-8.5M16.5 7l2.5 2.5M14.5 9l2 2"/>',
  tag:'<path d="M3.5 11.5v-7a1 1 0 0 1 1-1h7l9 9-8 8z"/><circle cx="8" cy="8" r="1.4"/>',
  list:'<path d="M9.5 6.5h10M9.5 12h10M9.5 17.5h10"/><circle cx="5" cy="6.5" r="1.1"/><circle cx="5" cy="12" r="1.1"/><circle cx="5" cy="17.5" r="1.1"/>',
  scale:'<path d="M12 4v16M8 20h8M5 7.5h14M12 4.5v3"/><path d="m5 7.5-2.7 6a2.7 2.7 0 0 0 5.4 0zM19 7.5l-2.7 6a2.7 2.7 0 0 0 5.4 0z"/>',
  check:'<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  x:'<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  chev:'<path d="m9 6 6 6-6 6"/>',
  chevDown:'<path d="m6 9 6 6 6-6"/>',
  updown:'<path d="m8 9.5 4-4 4 4M8 14.5l4 4 4-4"/>',
  back:'<path d="m15 6-6 6 6 6"/>',
  stop:'<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>',
  sun:'<circle cx="12" cy="12" r="3.8"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
  moon:'<path d="M19.5 14.6A7.8 7.8 0 0 1 9.4 4.5a7.8 7.8 0 1 0 10.1 10.1z"/>',
  auto:'<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17a8.5 8.5 0 0 0 0-17z" fill="currentColor"/>',
  seal:'<circle cx="12" cy="12" r="8.7"/><circle cx="12" cy="12" r="5.9" stroke-dasharray="1.6 1.9"/><path d="m9.4 12.1 1.8 1.8 3.5-3.6"/>',
  shield:'<path d="M12 3.2 4.8 6v5.6c0 4.3 3 8 7.2 9.2 4.2-1.2 7.2-4.9 7.2-9.2V6z"/>',
  shieldCheck:'<path d="M12 3.2 4.8 6v5.6c0 4.3 3 8 7.2 9.2 4.2-1.2 7.2-4.9 7.2-9.2V6z"/><path d="m8.8 12.2 2.2 2.2 4.2-4.3"/>',
  fp:'<path d="M12 11.2v3.4c0 1.7-.45 3.3-1.3 4.7"/><path d="M8.6 9.6a3.4 3.4 0 0 1 6.8 0v4c0 2.2-.5 4.3-1.5 6.1"/><path d="M5.7 15.6c.35-1 .5-2.1.5-3.2V10a5.8 5.8 0 0 1 10.4-3.5"/><path d="M17.8 9.6v2.8c0 1.3-.15 2.6-.45 3.9"/><path d="M3.6 12.5V10a8.4 8.4 0 0 1 3-6.4"/><path d="M9.5 2.4A8.4 8.4 0 0 1 20.4 10v1"/>',
  info:'<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/>',
  alert:'<path d="M10.3 4.3 2.9 17.5A2 2 0 0 0 4.6 20.5h14.8a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4.5M12 17h.01"/>',
  arrow:'<path d="M4.5 12h14M13 6.5l5.5 5.5-5.5 5.5"/>',
  clock:'<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  retry:'<path d="M4.5 12a7.5 7.5 0 0 1 13-5.1M19.5 12a7.5 7.5 0 0 1-13 5.1"/><path d="M17.8 3.5v3.7h-3.7M6.2 20.5v-3.7h3.7"/>',
  copy:'<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/>',
  plus:'<path d="M12 5v14M5 12h14"/>',
  minus:'<path d="M5 12h14"/>',
  ban:'<circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/>',
  search:'<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
  bolt:'<path d="M13 2.5 4.5 13.5H12l-1 8 8.5-11H12z"/>',
  coins:'<ellipse cx="9" cy="7" rx="5.5" ry="2.5"/><path d="M3.5 7v4c0 1.4 2.5 2.5 5.5 2.5s5.5-1.1 5.5-2.5V7"/><path d="M9.5 16.4c.9 1.2 3 2.1 5.5 2.1 3 0 5.5-1.1 5.5-2.5v-4c0-1.3-2.1-2.3-4.9-2.5"/>',
  package:'<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>',
  file:'<path d="M14 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8z"/><path d="M14 3.5V8h4.5"/>',
  sparkle:'<path d="M12 3.5c.6 4.4 2.1 5.9 6.5 6.5-4.4.6-5.9 2.1-6.5 6.5-.6-4.4-2.1-5.9-6.5-6.5 4.4-.6 5.9-2.1 6.5-6.5z"/><path d="M18.5 15.5c.25 1.6.9 2.25 2.5 2.5-1.6.25-2.25.9-2.5 2.5-.25-1.6-.9-2.25-2.5-2.5 1.6-.25 2.25-.9 2.5-2.5z"/>',
  pulse:'<path d="M3 12h4l2.5-6 5 12 2.5-6h4"/>',
  keyboard:'<rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6.5 10h.01M10 10h.01M13.5 10h.01M17 10h.01M7.5 14h9"/>',
  more:'<circle cx="5.5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18.5" cy="12" r="1.2"/>',
  lock:'<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>',
  cpu:'<rect x="6.5" y="6.5" width="11" height="11" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/><path d="M9.5 3v3.5M14.5 3v3.5M9.5 17.5V21M14.5 17.5V21M3 9.5h3.5M3 14.5h3.5M17.5 9.5H21M17.5 14.5H21"/>',
  terminal:'<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="m7 9.5 3 2.5-3 2.5M12.5 15h4.5"/>',
  user:'<circle cx="12" cy="8.5" r="3.8"/><path d="M4.5 20c1.2-3.6 4-5.5 7.5-5.5s6.3 1.9 7.5 5.5"/>',
  hourglass:'<path d="M7 3.5h10M7 20.5h10M8 3.5v3.2a4 4 0 0 0 1.6 3.2L12 12l2.4-2.1A4 4 0 0 0 16 6.7V3.5M8 20.5v-3.2a4 4 0 0 1 1.6-3.2L12 12l2.4 2.1a4 4 0 0 1 1.6 3.2v3.2"/>',
  logout:'<path d="M14.5 4.5h4a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5h-4M10 16.5 5.5 12 10 7.5M5.5 12H16"/>',
  grid:'<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>',
  expand:'<path d="M12 4v5M12 15v5M8.5 6.5 12 3l3.5 3.5M8.5 17.5 12 21l3.5-3.5"/>',
  target:'<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r=".9" fill="currentColor"/>',
  flag:'<path d="M5.5 21V4.5M5.5 4.5h11l-2 4 2 4h-11"/>',
};
// Pictures for empty and finished states: this page's own constants, like the icons.
const ART = {
  clear:'<circle cx="60" cy="56" r="54" fill="currentColor" fill-opacity=".06"/><circle cx="60" cy="56" r="40" fill="currentColor" fill-opacity=".06"/><rect x="26" y="22" width="68" height="68" rx="20" fill="none" stroke="currentColor" stroke-opacity=".25" stroke-width="1.5"/><rect x="38" y="34" width="44" height="44" rx="14" fill="none" stroke="currentColor" stroke-opacity=".45" stroke-width="1.5"/><path d="m48 56 8 8 16-17" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>',
  empty:'<rect x="22" y="30" width="76" height="56" rx="12" fill="none" stroke="currentColor" stroke-opacity=".3" stroke-width="1.5" stroke-dasharray="4 5"/><rect x="36" y="44" width="48" height="6" rx="3" fill="currentColor" fill-opacity=".18"/><rect x="36" y="56" width="32" height="6" rx="3" fill="currentColor" fill-opacity=".12"/><circle cx="88" cy="32" r="10" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M88 27.5v9M83.5 32h9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  gone:'<circle cx="60" cy="60" r="34" fill="none" stroke="currentColor" stroke-opacity=".3" stroke-width="1.5"/><path d="M47 47l26 26M73 47 47 73" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>',
};
const svgOf = (inner, cls, box) => { const t = document.createElement('template'); t.innerHTML = '<svg class="' + cls + '" viewBox="' + box + '" aria-hidden="true" focusable="false">' + inner + '</svg>'; return t.content.firstChild; };
// Icons and pictures are constants, never data: the only markup ever built from a string.
const ic = (name, cls) => svgOf(ICONS[name] || '', 'ic ' + (cls || ''), '0 0 24 24');
const art = (name) => svgOf(ART[name] || '', 'art', '0 0 120 120');

// Elements, built one by one, their words set with textContent. Handlers are kept on the element and called by one
// listener on the document, so a refreshed view can hand its new handlers to the elements already on the page.
function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = vis(v);
    else if (k === 'key') e.setAttribute('data-k', String(v));
    else if (k === 'style') for (const [p, x] of Object.entries(v)) e.style.setProperty(p, String(x));
    else if (k.startsWith('on')) { e.__on = e.__on || {}; e.__on[k.slice(2)] = v; }
    else if (k === 'checked') { e.checked = true; e.setAttribute('checked', ''); }
    else if (k === 'value') { e.value = String(v); e.setAttribute('value', String(v)); }
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  // Every word shown passes through vis, so a character that hides or turns text is always visible as a mark.
  for (const c of kids.flat(Infinity)) if (c !== null && c !== undefined && c !== false) e.append(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(vis(c)) : c);
  return e;
}
const NS = 'http://www.w3.org/2000/svg';
// SVG for charts, from numbers only.
function s(tag, attrs, ...kids) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v !== undefined && v !== null) e.setAttribute(k, String(v));
  for (const c of kids.flat()) if (c) e.append(c);
  return e;
}
for (const type of ['click', 'input', 'change', 'keydown', 'toggle', 'submit']) {
  document.addEventListener(type, (ev) => {
    for (let n = ev.target; n && n !== document; n = n.parentNode) {
      const f = n.__on && n.__on[type];
      if (f) { if (!n.disabled && n.getAttribute('aria-disabled') !== 'true') f(ev, n); return; }
    }
  }, true);
}

// Morphing: make the page's element match a freshly built one, keeping what is the same.
const keyOf = (n) => (n.nodeType === 1 ? n.getAttribute('data-k') : null);
function morph(a, b) {
  if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName || keyOf(a) !== keyOf(b) || (a.nodeType !== 1 && a.nodeType !== 3)) { a.replaceWith(b); return b; }
  if (a.nodeType === 3) { if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; return a; }
  for (const at of [...a.attributes]) if (at.name !== 'style' && !b.hasAttribute(at.name) && !(at.name === 'open' && a.tagName === 'DETAILS')) a.removeAttribute(at.name);
  for (const at of [...b.attributes]) if (at.name !== 'style' && a.getAttribute(at.name) !== at.value) a.setAttribute(at.name, at.value);
  if (a.style && a.style.cssText !== b.style.cssText) a.style.cssText = b.style.cssText;
  a.__on = b.__on;
  if (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA') {
    if (a.type === 'checkbox' || a.type === 'radio') a.checked = b.checked;
    else if (document.activeElement !== a && a.value !== b.value) a.value = b.value;
    if (a.tagName === 'TEXTAREA') return a;
  }
  const want = [...b.childNodes];
  if (want.some((c) => keyOf(c) !== null)) {
    const have = new Map();
    for (const c of a.childNodes) if (keyOf(c) !== null) have.set(keyOf(c), c);
    want.forEach((nb, i) => {
      const at = a.childNodes[i];
      const m = keyOf(nb) !== null ? have.get(keyOf(nb)) : undefined;
      if (m) { have.delete(keyOf(nb)); if (m !== at) a.insertBefore(m, at || null); morph(m, nb); }
      else if (at && keyOf(at) === null && keyOf(nb) === null) morph(at, nb);
      else a.insertBefore(nb, at || null);
    });
  } else {
    want.forEach((nb, i) => { const at = a.childNodes[i]; if (at) morph(at, nb); else a.append(nb); });
  }
  while (a.childNodes.length > want.length) a.lastChild.remove();
  return a;
}

// Words and numbers.
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many || one + 's');
const STATES = { proposed: 'Proposed', active: 'Running', waiting: 'Waiting', needs_you: 'Needs you', succeeded: 'Succeeded', failed: 'Failed', ended: 'Ended', reaped: 'Stopped', cancelled: 'Cancelled' };
const TONE = { active: 'run', needs_you: 'warn', waiting: 'warn', succeeded: 'ok', failed: 'bad', reaped: 'bad', cancelled: 'mute', proposed: 'mute', ended: 'mute' };
const OUTCOMES = { succeeded: ['Succeeded', 'ok'], failed_retryable: ['Failed, tried again', 'bad'], failed_final: ['Failed', 'bad'], guard_blocked: ['Blocked by a guard', 'warn'], policy_violation: ['Broke a policy', 'bad'], reaped: ['Stopped', 'mute'] };
const ENDINGS = { goals_met: 'its goals were met', goals_unmet: 'its goals were not met', deadline: 'its deadline passed', futility: 'its plan could not be finished', not_renewed: 'its lease was not renewed', purpose_moot: 'its purpose no longer applies', parent_ended: 'the group above it ended', project_cleared: 'the project was cleared', budget: 'its budget was spent', stopped_by_human: 'you stopped it', rogue: 'it acted outside its contract', authority_violation: 'it broke its authority' };
const ASKS = {
  'grant root': ['shieldCheck', 'Permissions', 'warn', 'Approving gives the project the permissions shown, until you change them.'],
  price: ['tag', 'Model price', '', 'Approving lets spend on this model be counted at this price.'],
  start: ['play', 'Start work', 'accent', 'Approving starts the group. Its plan comes back to you before any task runs.'],
  'run plan': ['list', 'Plan', 'accent', 'Approving lets the agent work through these tasks, within the limits shown.'],
  judge: ['scale', 'Judge a goal', 'accent', 'Approve if the goal is met; deny if it is not.'],
  renew: ['retry', 'Renewal', '', 'Approving keeps the standing group running for another term.'],
  end: ['stop', 'End a group', '', 'Approving ends the group.'],
  'passkey add': ['key', 'New passkey', 'warn', 'Approving lets one more passkey decide for this machine.'],
  'passkey revoke': ['key', 'Remove a passkey', 'warn', 'Approving stops a passkey from deciding for this machine.'],
  'install library': ['package', 'Library', 'warn', 'Approving installs the library and trusts its maker as shown.'],
  'exceed a budget': ['coins', 'Budget', 'warn', 'Approving lets the work spend past its budget.'],
  call: ['bolt', 'Tool call', '', 'Approving lets this one call go ahead.'],
};
const askOf = (r) => ASKS[r.ask] || ASKS.call;
const num = (x) => Number(x) || 0;
const money = (x, cur) => {
  const v = num(x);
  const t = v > 0 && v < 0.01 ? '< 0.01' : v.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return t + ' ' + (cur || 'USD');
};
const pct = (a, b) => (num(b) > 0 ? Math.min(100, Math.max(0, (num(a) / num(b)) * 100)) : 0);
const ts = (t) => (t ? Date.parse(t) : NaN);
function ago(t) {
  const ms = ts(t);
  if (!Number.isFinite(ms)) return '';
  const sec = Math.max(0, (Date.now() - ms) / 1000);
  if (sec < 45) return 'just now';
  if (sec < 3600) return Math.round(sec / 60) + ' min ago';
  if (sec < 86400) return Math.round(sec / 3600) + ' h ago';
  if (sec < 172800) return 'yesterday';
  return Math.round(sec / 86400) + ' days ago';
}
function dur(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return sec + ' s';
  const m = Math.floor(sec / 60);
  if (m < 60) return m + ' min ' + String(sec % 60).padStart(2, '0') + ' s';
  return Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0') + ' min';
}
function clock(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const hh = Math.floor(sec / 3600);
  const mm = String(Math.floor((sec % 3600) / 60)).padStart(hh > 0 ? 2 : 1, '0');
  return (hh > 0 ? hh + ':' : '') + mm + ':' + String(sec % 60).padStart(2, '0');
}
const full = (t) => (Number.isFinite(ts(t)) ? new Date(ts(t)).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }) : '');
function dayName(t) {
  const d = new Date(ts(t));
  const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(new Date()) - start(d)) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
}
// Times that move by themselves: the ticker rewrites these each second, between refreshes.
const agoEl = (t, cls) => h('time', { class: cls || '', datetime: t, 'data-ago': t, 'data-tip': full(t), text: ago(t) });
const sinceEl = (t, cls) => h('span', { class: 'tnum ' + (cls || ''), 'data-since': t, text: clock(Date.now() - ts(t)) });
const untilEl = (t, cls) => h('span', { class: 'tnum ' + (cls || ''), 'data-until': t, text: ts(t) > Date.now() ? clock(ts(t) - Date.now()) : 'passed' });
function tick() {
  for (const e of document.querySelectorAll('[data-ago]')) { const v = ago(e.getAttribute('data-ago')); if (e.textContent !== v) e.textContent = v; }
  for (const e of document.querySelectorAll('[data-since]')) e.textContent = clock(Date.now() - ts(e.getAttribute('data-since')));
  for (const e of document.querySelectorAll('[data-until]')) { const t = ts(e.getAttribute('data-until')); e.textContent = t > Date.now() ? clock(t - Date.now()) : 'passed'; }
}
// Characters that hide or reorder text (bidirectional controls, zero-width and other invisible ones) are shown as a
// visible mark in what the agent wrote, so nothing reads differently from what it is.
const vis = (t) => String(t).replace(/[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFB]|\uDB40[\uDC00-\uDC7F]/g, '␣');

// Small parts used everywhere.
const pill = (state, text) => h('span', { class: 'pill ' + (TONE[state] || state || '') }, h('i', { class: 'pill-dot' }), text || STATES[state] || String(state).replace(/_/g, ' '));
const kbd = (...keys) => h('span', { class: 'kbds', 'aria-hidden': 'true' }, ...keys.map((k) => h('kbd', { text: k })));
const hueOf = (name) => { let x = 7; for (const c of String(name)) x = (x * 31 + c.charCodeAt(0)) % 9973; return x % 8; };
const avatar = (name, cls) => h('span', { class: 'avatar hue-' + hueOf(name) + ' ' + (cls || ''), 'aria-hidden': 'true', text: String(name).replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '·' });
const chip = (name) => h('span', { class: 'chip' }, avatar(name, 'xs'), h('span', { text: name }));
const meter = (a, b, tone) => h('span', { class: 'meter ' + (tone || (pct(a, b) >= 90 ? 'bad' : pct(a, b) >= 70 ? 'warn' : '')), role: 'meter', 'aria-label': 'Spent', 'aria-valuemin': '0', 'aria-valuemax': String(num(b)), 'aria-valuenow': String(num(a)) }, h('i', { style: { width: pct(a, b).toFixed(2) + '%' } }));
function ring(value, size, tone) {
  const r = (size - 5) / 2;
  const c = 2 * Math.PI * r;
  const mid = size / 2;
  return s('svg', { class: 'ring ' + (tone || ''), width: size, height: size, viewBox: '0 0 ' + size + ' ' + size, 'aria-hidden': 'true' },
    s('circle', { class: 'ring-bg', cx: mid, cy: mid, r }),
    s('circle', { class: 'ring-fg', cx: mid, cy: mid, r, 'stroke-dasharray': (c * Math.min(100, value) / 100).toFixed(2) + ' ' + c.toFixed(2), transform: 'rotate(-90 ' + mid + ' ' + mid + ')' }));
}
function spark(values, w, hgt) {
  const max = Math.max(1, ...values);
  const step = w / Math.max(1, values.length - 1);
  const pts = values.map((v, i) => [i * step, hgt - 2 - (v / max) * (hgt - 6)]);
  const line = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join('');
  return s('svg', { class: 'spark', viewBox: '0 0 ' + w + ' ' + hgt, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
    s('path', { class: 'spark-fill', d: line + 'L' + w + ' ' + hgt + 'L0 ' + hgt + 'Z' }), s('path', { class: 'spark-line', d: line }));
}
const empty = (picture, title, text, ...more) => h('div', { class: 'empty' }, art(picture), h('p', { class: 'empty-t', text: title }), text ? h('p', { class: 'empty-s', text }) : null, ...more);
function copy(value) {
  navigator.clipboard.writeText(value).then(() => toast('Copied to the clipboard.', 'ok', 2200), () => toast('The browser did not allow copying.', 'bad'));
}
const copyBtn = (value, label) => h('button', { class: 'icon-btn sm', type: 'button', 'aria-label': label || 'Copy', 'data-tip': label || 'Copy', onclick: () => copy(value) }, ic('copy', 'sm'));

// Toasts: one live region, read out politely.
function toast(text, tone, ms, open) {
  const box = document.getElementById('toasts');
  const t = h('div', { class: 'toast ' + (tone || 'info') + (open ? ' act' : '') }, ic(tone === 'ok' ? 'check' : tone === 'bad' ? 'alert' : tone === 'new' ? 'inbox' : 'info', 'sm'), h('span', { text }), open ? h('button', { class: 'toast-a', type: 'button', onclick: () => { open(); t.remove(); } }, 'Open', ic('arrow', 'sm')) : null);
  box.append(t);
  while (box.children.length > 3) box.firstChild.remove();
  const gone = () => { t.classList.add('out'); setTimeout(() => t.remove(), 220); };
  let timer = setTimeout(gone, ms || 5200);
  t.addEventListener('pointerenter', () => clearTimeout(timer));
  t.addEventListener('pointerleave', () => { timer = setTimeout(gone, 2000); });
}

// Tooltips: any element with data-tip, on hover or keyboard focus, its words set as text.
const tip = { el: null, timer: 0, on: null };
function showTip(target) {
  const text = target.getAttribute('data-tip');
  if (!text || !target.isConnected) return;
  tip.el = tip.el || document.getElementById('tip');
  tip.el.textContent = vis(text);
  tip.el.classList.add('show');
  tip.on = target;
  const r = target.getBoundingClientRect();
  const w = tip.el.offsetWidth;
  const left = Math.min(innerWidth - w - 8, Math.max(8, r.left + r.width / 2 - w / 2));
  const above = r.top > tip.el.offsetHeight + 14;
  tip.el.style.left = left + 'px';
  tip.el.style.top = (above ? r.top - tip.el.offsetHeight - 8 : r.bottom + 8) + 'px';
}
function hideTip() { clearTimeout(tip.timer); tip.on = null; if (tip.el) tip.el.classList.remove('show'); }
document.addEventListener('pointerover', (ev) => {
  const t = ev.target.closest && ev.target.closest('[data-tip]');
  if (t === tip.on) return;
  hideTip();
  if (t) tip.timer = setTimeout(() => showTip(t), 350);
});
document.addEventListener('focusin', (ev) => { hideTip(); const t = ev.target.closest && ev.target.closest('[data-tip]'); if (t && t.matches(':focus-visible')) showTip(t); });
for (const type of ['focusout', 'scroll', 'keydown', 'pointerdown']) document.addEventListener(type, hideTip, true);

// Dialogs: the browser's own modal dialog, which holds focus and closes on Escape.
function modal(cls, build) {
  const d = h('dialog', { class: 'modal ' + (cls || '') });
  document.body.append(d);
  d.addEventListener('close', () => setTimeout(() => d.remove(), 200));
  d.addEventListener('click', (ev) => { if (ev.target === d) d.close(); });
  build(d);
  d.showModal();
  return d;
}
function confirmDialog(o) {
  return new Promise((resolve) => {
    let answer = false;
    const d = modal('confirm', (d) => {
      d.append(h('div', { class: 'modal-body' },
        h('span', { class: 'modal-ic ' + (o.tone || '') }, ic(o.icon || 'alert')),
        h('h2', { class: 'modal-t', text: o.title }),
        h('p', { class: 'modal-s', text: o.text })),
      h('div', { class: 'modal-foot' },
        h('button', { class: 'btn', type: 'button', onclick: () => d.close() }, 'Cancel'),
        h('button', { class: 'btn ' + (o.tone === 'bad' ? 'danger-solid' : 'primary'), type: 'button', 'data-default': '', onclick: () => { answer = true; d.close(); } }, o.yes)));
    });
    d.addEventListener('close', () => resolve(answer));
    setTimeout(() => { const b = d.querySelector('[data-default]'); if (b) b.focus(); }, 0);
  });
}

// Light, dark, or as the system is: kept for this browser only.
const THEMES = ['system', 'light', 'dark'];
let theme = 'system';
try { const t = localStorage.getItem('aas-theme'); theme = THEMES.includes(t) ? t : 'system'; } catch (e) { theme = 'system'; }
function applyTheme() {
  const r = document.documentElement;
  if (theme === 'system') delete r.dataset.theme; else r.dataset.theme = theme;
}
function cycleTheme() {
  theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
  try { localStorage.setItem('aas-theme', theme); } catch (e) { /* kept for this page only */ }
  applyTheme();
  toast(theme === 'system' ? 'Following the system theme.' : theme === 'dark' ? 'Dark theme.' : 'Light theme.', 'info', 2000);
  render();
}
applyTheme();
`;
