/**
 * The console's client, part two: its state, its words for what the record says, and the frame around every view
 * (aas docs/console-plan.md). STATE comes before the views; BOOT, which wires the page up and starts it, comes last.
 */
export const STATE = String.raw`
// What the Sentinel last said, and how the page stands with it.
let D = null;
let raw = '';
let live = 'connecting';
let filter = 'all';
try { filter = sessionStorage.getItem('aas-filter') || 'all'; } catch (e) { filter = 'all'; }
// The requests chosen on Waiting, by id, kept across refreshes; and the actions waiting on the person or the Sentinel.
const picked = new Set();
const busy = new Set();
// Requests just decided, shown leaving until the next answer drops them.
const leaving = new Set();
// The session's id: handed over once in the URL's fragment by the link, then kept for this tab only and sent in a
// header (never a cookie, which every localhost port would receive).
let SID = null;
try {
  const m = /^#s=([A-Za-z0-9_-]{43})$/.exec(location.hash);
  if (m) { sessionStorage.setItem('aas-console', m[1]); history.replaceState(null, '', '/console#home'); }
  SID = sessionStorage.getItem('aas-console');
} catch (e) {
  SID = null;
}
async function post(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aas-session': SID || '' }, body: JSON.stringify(body) });
  const out = await r.json();
  if (out.signedOut === true) sessionEnded();
  return out;
}
const b64 = (x) => Uint8Array.from(atob(x.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const unb64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
// The browser's passkey prompt over a challenge the project made; what comes back goes to the project to check.
async function passkey(c) {
  const a = await navigator.credentials.get({ publicKey: { challenge: b64(c.challenge), rpId: c.rpId, userVerification: 'required', allowCredentials: c.allow.map((id) => ({ type: 'public-key', id: b64(id) })) } });
  return { credentialId: a.id, authenticatorData: unb64(a.response.authenticatorData), clientDataJSON: unb64(a.response.clientDataJSON), signature: unb64(a.response.signature) };
}

// Where the page is.
function routeOf() {
  try { return (location.hash || '#home').slice(1).split('/').map(decodeURIComponent); } catch (e) { return ['home']; }
}
const go = (hash) => { if (location.hash !== hash) location.hash = hash; else render(); };
const enc = encodeURIComponent;
const groupHref = (p, g) => '#group/' + enc(p.project.name) + '/' + enc(g.id);
const reqHref = (p, r) => '#waiting/' + enc(p.project.name) + '/' + enc(r.id);
const shown = () => (D ? D.projects.filter((p) => filter === 'all' || p.project.name === filter) : []);
const allPending = () => shown().flatMap((p) => p.pending.map((r) => [p, r])).sort((a, b) => ts(a[1].requestedAt) - ts(b[1].requestedAt));
const allGroups = () => shown().flatMap((p) => p.groups.map((g) => [p, g]));
const workTasks = (g) => g.tasks.filter((t) => !t.id.startsWith('check-'));
const stepTone = (state) => ({ succeeded: 'ok', active: 'run', failed: 'bad', needs_you: 'warn', waiting: 'warn', reaped: 'mute', cancelled: 'mute' })[state] || 'idle';
const endTone = (g) => (g.ended ? (g.ended.how === 'succeeded' ? 'ok' : g.ended.how === 'failed' ? 'bad' : 'mute') : TONE[g.state] || 'run');
const firstLine = (t) => String(t).split('\n').find((l) => l.trim()) || '';
function spentDay(ps) {
  const by = new Map();
  for (const p of ps) for (const x of (p.day ? p.day.spent : [])) by.set(x.currency, (by.get(x.currency) || 0) + num(x.amount));
  const list = [...by].sort((a, b) => (a[0] === 'USD' ? -1 : b[0] === 'USD' ? 1 : 0));
  return list.length ? list : [['USD', 0]];
}
const callsDay = (ps) => Array.from({ length: 24 }, (_, i) => ps.reduce((n, p) => n + (p.day && p.day.calls[i] ? p.day.calls[i] : 0), 0));

// The record in words. Ids name their group: tasks "<group>.<name>", planning "plan-<group>", attempts "<task>.<n>".
function groupFromId(id) {
  const t = String(id || '');
  if (t.startsWith('plan-') || t.startsWith('check-')) return t.slice(t.indexOf('-') + 1).replace(/(\.again)?(\.\d+)?$/, '');
  return t.split('.')[0] || null;
}
function shortTask(id) {
  const t = String(id || '');
  if (t.startsWith('plan-')) return /\.again(\.\d+)?$/.test(t) ? 'plan, again' : 'plan';
  const g = groupFromId(t);
  return g && t.startsWith(g + '.') ? t.slice(g.length + 1) : t;
}
const attemptName = (id) => { const t = String(id || ''); const i = t.lastIndexOf('.'); return i > 0 ? shortTask(t.slice(0, i)) + ' #' + t.slice(i + 1) : t; };
function requestWords(id) {
  const t = String(id || '');
  if (t.startsWith('start-')) return 'starting work';
  if (t.startsWith('run-plan-')) return 'the plan for ' + t.slice(9);
  const j = /^judge-(.+)-[^-]+-[0-9a-f]{32}$/.exec(t);
  if (j) return 'whether ' + j[1] + ' met its goal';
  if (t.startsWith('grant-')) return 'the project’s permissions';
  if (t.startsWith('price-')) return 'a model price';
  return 'request ' + t.slice(0, 28);
}
const micro = (x, cur) => (num(x) / 1e6).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 4 }) + ' ' + (cur || 'USD');
// Each event: its icon, its tone, what it says, and its kind (decision, work, spend, trust, fault, or detail).
const EVENTS = {
  'approval.requested': (b) => ['inbox', 'warn', 'Asked you about ' + requestWords(b.request), 'decision'],
  'approval.decided': (b) => [b.decision === 'approve' ? 'fp' : 'ban', b.decision === 'approve' ? 'ok' : 'bad', (b.decision === 'approve' ? 'You approved ' : 'You denied ') + requestWords(b.request) + ', with your passkey', 'decision'],
  'request.handled': (b) => ['check', '', 'Carried out your decision on ' + requestWords(b.request), 'detail'],
  'group.created': (b) => ['layers', 'accent', 'Created ' + b.group, 'detail'],
  'group.started': (b) => ['play', 'accent', 'Started ' + b.group, 'work'],
  'group.moved': (b) => ['arrow', TONE[b.to] || '', b.group + ' is now ' + (STATES[b.to] || String(b.to)).toLowerCase(), b.to === 'active' ? 'detail' : 'work'],
  'group.ended': (b) => [b.how === 'succeeded' ? 'flag' : 'x', b.how === 'succeeded' ? 'ok' : 'bad', b.group + (b.how === 'succeeded' ? ' succeeded: ' : ' ' + (STATES[b.how] || String(b.how)).toLowerCase() + ': ') + (ENDINGS[b.reason] || String(b.reason).replace(/_/g, ' ')), 'work'],
  'task.created': (b) => ['plus', '', 'Planned ' + shortTask(b.task) + ' in ' + groupFromId(b.task), 'work'],
  'task.moved': (b) => ['arrow', TONE[b.to] || '', 'Task ' + shortTask(b.task) + ' in ' + groupFromId(b.task) + ' ' + ({ active: 'began', succeeded: 'succeeded', failed: 'failed' }[b.to] || 'is now ' + (STATES[b.to] || String(b.to)).toLowerCase()), b.to === 'active' ? 'detail' : 'work'],
  'attempt.opened': (b) => ['play', '', 'Opened an attempt at ' + shortTask(b.task), 'detail'],
  'attempt.folder': (b) => ['file', '', 'Made a folder for attempt ' + attemptName(b.attempt), 'detail'],
  'attempt.started': (b) => ['play', 'run', 'Attempt ' + attemptName(b.attempt) + ' started', 'work'],
  'attempt.ended': (b) => [b.failed ? 'x' : 'check', b.failed ? 'bad' : '', 'Attempt ' + attemptName(b.attempt) + (b.scanFailed ? ': its files could not be checked, so nothing it left is trusted' : b.stoppedFor ? ' was stopped: ' + String(b.stoppedFor).replace(/_/g, ' ') : b.failed ? ' failed' : ' finished'), b.failed || b.stoppedFor ? 'fault' : 'detail'],
  'attempt.closed': (b) => { const o = OUTCOMES[b.outcome] || [String(b.outcome), '']; return [o[1] === 'ok' ? 'check' : 'x', o[1], 'Attempt ' + attemptName(b.attempt) + ': ' + o[0].toLowerCase(), o[1] === 'ok' ? 'work' : 'fault']; },
  'attempt.changes': (b) => ['file', '', 'Attempt ' + attemptName(b.attempt) + ' changed ' + plural(num(b.files), 'file') + (b.unexamined ? ' (' + b.unexamined + ' more not looked at)' : ''), 'work'],
  'model.request': (b) => ['sparkle', b.status && b.status !== 200 ? 'bad' : '', 'Model call from ' + attemptName(b.attempt) + (b.status && b.status !== 200 ? ', answered ' + b.status : ''), 'spend'],
  'spend.recorded': (b) => ['coins', '', attemptName(b.attempt) + ' spent ' + micro(b.cost, b.currency) + ' on ' + b.model, 'spend'],
  'action.reported': (b) => ['terminal', '', attemptName(b.attempt) + ' used ' + b.tool, 'work'],
  'goal.assessed': (b) => [b.passed ? 'target' : 'scale', b.passed ? 'ok' : '', b.group + (b.passed ? ' met its goal' : ' has not met its goal yet'), b.passed ? 'work' : 'detail'],
  'plan.refused': (b) => ['ban', 'bad', 'Refused the plan for ' + b.group + ': ' + b.why, 'fault'],
  'grant.issued': () => ['shieldCheck', 'ok', 'Issued the project’s permissions', 'trust'],
  'price.recorded': (b) => ['tag', '', 'Recorded a price for ' + b.model, 'trust'],
  'price.approved': (b) => ['tag', 'ok', 'Approved the price of ' + b.model, 'trust'],
  'passkey.used': () => ['fp', '', 'A passkey was used', 'detail'],
  'passkey.shared': () => ['key', '', 'A passkey was shared with this project', 'trust'],
  'library.written': (b) => ['package', '', 'The library moved to revision ' + b.revision, 'trust'],
  'library.published': (b) => ['seal', 'ok', 'Released ' + b.library + ' ' + b.releaseVersion + (b.by === 'passkey' ? ', endorsed with a passkey' : ''), 'trust'],
  'judgement.recorded': () => ['sparkle', '', 'Laya gave a second opinion', 'detail'],
  'session.opened': (b) => ['user', '', 'Opened a page' + (b.kind ? ' to ' + b.kind : ''), 'detail'],
  'contract.awarded': (b) => ['file', '', 'Awarded a ' + (b.kind || 'work') + ' contract', 'detail'],
  'evidence.recorded': (b) => ['list', '', 'Kept evidence: ' + String(b.kind || '').replace(/_/g, ' '), 'detail'],
};
const FAULTY = /refus|denied|violat|rogue/;
function humanize(e) {
  const b = e.body || {};
  const f = EVENTS[e.event];
  const bad = FAULTY.test(e.event);
  const m = f ? f(b) : [bad ? 'ban' : 'info', bad ? 'bad' : '', e.event.replace(/[._]/g, ' '), bad ? 'fault' : 'detail'];
  return { icon: m[0], tone: m[1], text: m[2], kind: m[3], group: b.group || groupFromId(b.task || b.attempt) || null };
}
`;

export const BOOT = String.raw`
// The frame: the rail (laptop), the top bar, and the tabs (phone).
const SECTIONS = [
  ['home', 'home', 'Home', 'H'], ['waiting', 'inbox', 'Waiting', 'W'], ['start', 'play', 'Start work', 'S'], ['groups', 'layers', 'Groups', 'G'],
  ['library', 'seal', 'Share library', 'L'], ['record', 'chain', 'Record', 'R'], ['machine', 'machine', 'This machine', 'M'],
];
let menuOpen = false;
function sectionOf(parts) { return parts[0] === 'group' ? 'groups' : SECTIONS.some((x) => x[0] === parts[0]) ? parts[0] : 'home'; }
function navLink(it, here, compact) {
  const n = it[0] === 'waiting' ? allPending().length : 0;
  return h('a', { class: 'nav-a', href: '#' + it[0], 'aria-current': here === it[0] ? 'page' : null, key: it[0] },
    ic(it[1]), h('span', { class: 'nav-t', text: it[2] }),
    n > 0 ? h('span', { class: 'count', text: String(n), 'aria-label': n + ' waiting' }) : compact ? null : h('span', { class: 'nav-k' }, kbd('G', it[3])));
}
const brandMark = () => svgOf('<rect class="m-o" x="0" y="0" width="28" height="28" rx="8.5"/><rect class="m-i" x="5.5" y="5.5" width="17" height="17" rx="5.5"/><rect class="m-c" x="10.25" y="10.25" width="7.5" height="7.5" rx="2.4"/>', 'mark', '0 0 28 28');
const themeBtn = () => h('button', { class: 'icon-btn', type: 'button', onclick: cycleTheme, 'aria-label': 'Theme: ' + theme + '. Switch it', 'data-tip': 'Theme: ' + (theme === 'system' ? 'as the system' : theme) }, ic(theme === 'dark' ? 'moon' : theme === 'light' ? 'sun' : 'auto', 'sm'));
function frame(parts) {
  const here = sectionOf(parts);
  const ps = D.projects;
  const cur = ps.find((p) => p.project.name === filter);
  const label = cur ? cur.project.name : 'All projects';
  morph(document.getElementById('switcher'), h('div', { id: 'switcher', class: 'switcher' + (menuOpen ? ' open' : '') },
    h('button', { class: 'switch-btn', type: 'button', 'aria-expanded': String(menuOpen), 'aria-controls': 'switch-menu', onclick: () => { menuOpen = !menuOpen; render(); } },
      cur ? avatar(cur.project.name) : h('span', { class: 'avatar all' }, ic('grid', 'sm')),
      h('span', { class: 'switch-main' }, h('span', { class: 'switch-l', text: 'Showing' }), h('span', { class: 'switch-v', text: label })), ic('updown', 'sm')),
    menuOpen ? h('div', { class: 'switch-menu', id: 'switch-menu' },
      ...[null].concat(ps).map((p) => {
        const name = p ? p.project.name : 'all';
        const n = p ? p.pending.length : D.projects.reduce((x, q) => x + q.pending.length, 0);
        return h('button', { type: 'button', class: 'switch-item', 'aria-pressed': String(filter === name), onclick: () => setFilter(name) },
          p ? avatar(p.project.name, 'sm') : h('span', { class: 'avatar sm all' }, ic('grid', 'sm')), h('span', { class: 'switch-name', text: p ? p.project.name : 'All projects' }),
          n > 0 ? h('span', { class: 'count', text: String(n) }) : null, filter === name ? ic('check', 'sm') : null);
      })) : null));
  morph(document.getElementById('nav'), h('nav', { class: 'nav', id: 'nav', 'aria-label': 'Sections' },
    h('p', { class: 'nav-h', text: 'Work' }), ...SECTIONS.slice(0, 4).map((it) => navLink(it, here)),
    h('p', { class: 'nav-h', text: 'Trust' }), ...SECTIONS.slice(4, 6).map((it) => navLink(it, here)),
    h('p', { class: 'nav-h', text: 'Machine' }), navLink(SECTIONS[6], here)));
  const m = D.machine;
  morph(document.getElementById('side-foot'), h('div', { class: 'side-foot', id: 'side-foot' },
    h('a', { class: 'health', href: '#machine' },
      h('span', { class: 'health-row' }, h('i', { class: 'dot ' + (live === 'live' ? 'ok' : 'warn') }), h('span', { text: live === 'live' ? 'Sentinel running' : 'Sentinel not answering' })),
      h('span', { class: 'health-row dim' }, h('i', { class: 'dot ' + (m.engine ? 'ok' : 'off') }), h('span', { text: (m.isolation === 'standard' ? 'Standard' : 'Basic') + ' mode · Laya ' + (m.engine ? 'on' : 'off') }))),
    h('div', { class: 'side-tools' },
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Keyboard shortcuts', 'data-tip': 'Keyboard shortcuts (?)', onclick: showHelp }, ic('keyboard', 'sm')),
      themeBtn())));
  const crumbs = [[label, '#home']];
  if (here !== 'home') crumbs.push([SECTIONS.find((x) => x[0] === here)[2], '#' + here]);
  if (parts[0] === 'group' && parts[2]) crumbs.push([parts[2], location.hash]);
  morph(document.getElementById('top'), h('header', { class: 'top', id: 'top' },
    h('a', { class: 'top-brand', href: '#home', 'aria-label': 'AAS home' }, brandMark()),
    h('nav', { class: 'crumbs', 'aria-label': 'Breadcrumb' }, ...crumbs.map((c, i) => [i ? ic('chev', 'sm crumb-sep') : null, h('a', { href: c[1], class: 'crumb' + (i === crumbs.length - 1 ? ' here' : ''), 'aria-current': i === crumbs.length - 1 ? 'page' : null, text: c[0] })])),
    h('span', { class: 'livebadge ' + live, 'data-tip': live === 'live' ? 'Updated every two seconds' : 'Trying again every two seconds' }, h('i'), live === 'live' ? 'Live' : live === 'offline' ? 'Offline' : 'Connecting'),
    h('button', { class: 'search', type: 'button', onclick: openPalette, 'aria-label': 'Search and jump (Command K)' }, ic('search', 'sm'), h('span', { class: 'search-t', text: 'Search or jump to…' }), kbd('⌘', 'K')),
    h('span', { class: 'top-theme' }, themeBtn())));
  morph(document.getElementById('tabs'), h('nav', { class: 'tabs', id: 'tabs', 'aria-label': 'Sections' },
    ...SECTIONS.slice(0, 4).map((it) => navLink(it, here, true)),
    h('button', { class: 'nav-a', type: 'button', onclick: moreSheet, 'aria-current': ['library', 'record', 'machine'].includes(here) ? 'page' : null }, ic('more'), h('span', { class: 'nav-t', text: 'More' }))));
  const n = allPending().length;
  document.title = (n ? '(' + n + ') ' : '') + (here === 'home' ? 'AAS console' : SECTIONS.find((x) => x[0] === here)[2] + ' · AAS');
}
function setFilter(name) {
  filter = name;
  menuOpen = false;
  try { sessionStorage.setItem('aas-filter', name); } catch (e) { /* this page only */ }
  render();
}
function moreSheet() {
  modal('sheet', (d) => {
    d.append(h('div', { class: 'sheet-body' }, h('p', { class: 'sheet-h', text: 'More' }),
      ...SECTIONS.slice(4).map((it) => h('a', { class: 'sheet-a', href: '#' + it[0], onclick: () => d.close() }, ic(it[1]), h('span', { text: it[2] }), ic('chev', 'sm'))),
      h('button', { class: 'sheet-a', type: 'button', onclick: () => { d.close(); cycleTheme(); } }, ic('auto'), h('span', { text: 'Theme: ' + theme }), ic('chev', 'sm'))));
  });
}

// Search and jump: every section, action, project, group and request, by typing a few letters.
function paletteItems() {
  const items = [];
  for (const [p, r] of allPending()) { const a = askOf(r); items.push({ group: 'Waiting for you', icon: a[0], title: a[1] + (r.group ? ' · ' + r.group : ''), sub: p.project.name + ' · ' + ago(r.requestedAt), run: () => go(reqHref(p, r)) }); }
  items.push({ group: 'Actions', icon: 'play', title: 'Start work', sub: 'A goal or a written group', keys: ['C'], run: () => go('#start') });
  if (allPending().length > 1) items.push({ group: 'Actions', icon: 'fp', title: 'Review everything waiting together', sub: 'Each in full, then one decision', run: () => { for (const [, r] of allPending()) picked.add(r.id); go('#waiting/~chosen'); } });
  items.push({ group: 'Actions', icon: 'auto', title: 'Switch theme', sub: 'Now: ' + theme, run: cycleTheme });
  items.push({ group: 'Actions', icon: 'keyboard', title: 'Keyboard shortcuts', keys: ['?'], run: showHelp });
  items.push({ group: 'Actions', icon: 'shieldCheck', title: 'Copy the command that checks the record', sub: 'aas audit verify', run: () => copy('aas audit verify') });
  for (const it of SECTIONS) items.push({ group: 'Go to', icon: it[1], title: it[2], keys: ['G', it[3]], run: () => go('#' + it[0]) });
  items.push({ group: 'Projects', icon: 'grid', title: 'Show all projects', run: () => setFilter('all') });
  for (const p of D.projects) items.push({ group: 'Projects', avatar: p.project.name, title: 'Show only ' + p.project.name, sub: p.project.agent ? p.project.agent.name + ' · ' + p.project.agent.model : 'No agent named', run: () => setFilter(p.project.name) });
  for (const [p, g] of allGroups()) items.push({ group: 'Groups', icon: 'layers', title: g.id, sub: p.project.name + ' · ' + (g.ended ? (g.ended.how === 'succeeded' ? 'Succeeded' : STATES[g.ended.how] || g.ended.how) : STATES[g.state] || g.state) + ' · ' + g.purpose, run: () => go(groupHref(p, g)) });
  return items;
}
function openPalette() {
  if (!D || document.querySelector('dialog.palette')) return;
  const all = paletteItems();
  const SHOWN = 60;
  let found = all.slice(0, SHOWN);
  let at = 0;
  modal('palette', (d) => {
    const input = h('input', { class: 'pal-in', type: 'text', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'pal-list', 'aria-label': 'Search sections, actions, groups and requests', placeholder: 'Search sections, actions, groups, requests…', autocomplete: 'off', spellcheck: 'false' });
    const list = h('div', { class: 'pal-list', id: 'pal-list', role: 'listbox', 'aria-label': 'Results' });
    const draw = () => {
      let last = '';
      const rows = [];
      found.forEach((it, i) => {
        if (it.group !== last) { rows.push(h('p', { class: 'pal-h', role: 'presentation', text: it.group })); last = it.group; }
        rows.push(h('div', { class: 'pal-item', role: 'option', id: 'pal-' + i, 'aria-selected': String(i === at), onclick: () => { d.close(); it.run(); } },
          it.avatar ? avatar(it.avatar, 'sm') : h('span', { class: 'pal-ic' }, ic(it.icon, 'sm')),
          h('span', { class: 'pal-main' }, h('span', { class: 'pal-t', text: it.title }), it.sub ? h('span', { class: 'pal-s', text: it.sub }) : null),
          it.keys ? kbd(...it.keys) : null));
      });
      if (found.length === 0) rows.push(h('p', { class: 'pal-none', text: 'Nothing matches.' }));
      list.replaceChildren(...rows);
      input.setAttribute('aria-activedescendant', found.length ? 'pal-' + at : '');
      const sel = list.querySelector('[aria-selected="true"]');
      if (sel) sel.scrollIntoView({ block: 'nearest' });
    };
    input.addEventListener('input', () => {
      const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
      // Best matches first, each kept under its own heading: groups in the order of their best match.
      const scored = all.map((it) => [it, (it.title + ' ' + (it.sub || '') + ' ' + it.group).toLowerCase()])
        .filter(([, t]) => words.every((w) => t.includes(w))).map(([it, t]) => [it, t.indexOf(words[0])]);
      const best = new Map();
      for (const [it, sc] of scored) if (!best.has(it.group) || sc < best.get(it.group)) best.set(it.group, sc);
      const order = [...best.keys()].sort((a, b) => best.get(a) - best.get(b));
      found = (words.length === 0 ? all : scored.sort((a, b) => order.indexOf(a[0].group) - order.indexOf(b[0].group) || a[1] - b[1]).map(([it]) => it)).slice(0, SHOWN);
      at = 0;
      draw();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); at = Math.min(found.length - 1, at + 1); draw(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); at = Math.max(0, at - 1); draw(); }
      else if (e.key === 'Enter' && found[at]) { e.preventDefault(); const it = found[at]; d.close(); it.run(); }
    });
    d.append(h('div', { class: 'pal-top' }, ic('search'), input, kbd('esc')), list, h('div', { class: 'pal-foot' }, kbd('↑', '↓'), h('span', { text: 'to move' }), kbd('↵'), h('span', { text: 'to open' })));
    draw();
    setTimeout(() => input.focus(), 0);
  });
}
const SHORTCUTS = [
  ['Search or jump', ['⌘', 'K']], ['Search or jump', ['/']], ['Start work', ['C']], ['This list', ['?']],
  ['Home', ['G', 'H']], ['Waiting', ['G', 'W']], ['Start work', ['G', 'S']], ['Groups', ['G', 'G']], ['Share library', ['G', 'L']], ['Record', ['G', 'R']], ['This machine', ['G', 'M']],
  ['Next, previous', ['J', 'K']], ['Open', ['↵']], ['Choose a request', ['X']], ['Approve', ['A']], ['Deny', ['D']], ['Clear the choice', ['esc']],
];
function showHelp() {
  if (document.querySelector('dialog.help')) return;
  modal('help', (d) => {
    d.append(h('div', { class: 'help-head' }, h('h2', { text: 'Keyboard shortcuts' }), h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close', onclick: () => d.close() }, ic('x', 'sm'))),
      h('div', { class: 'help-grid' }, ...[['Anywhere', SHORTCUTS.slice(0, 4)], ['Go to', SHORTCUTS.slice(4, 11)], ['In lists and on Waiting', SHORTCUTS.slice(11)]].map(([t, rows]) =>
        h('section', {}, h('h3', { text: t }), ...rows.map(([what, keys]) => h('div', { class: 'help-row' }, h('span', { text: what }), kbd(...keys)))))));
  });
}

// Keys: never while typing, never over a dialog.
let gAt = 0;
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); return; }
  if (e.metaKey || e.ctrlKey || e.altKey || !D || live === 'ended') return;
  const el = document.activeElement;
  const typing = el && ((el.tagName === 'INPUT' && !['checkbox', 'radio', 'button'].includes(el.type)) || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
  if (typing) { if (e.key === 'Escape') el.blur(); return; }
  if (document.querySelector('dialog[open]')) return;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (gAt && Date.now() - gAt < 1500) {
    gAt = 0;
    const to = { h: '#home', w: '#waiting', s: '#start', g: '#groups', l: '#library', r: '#record', m: '#machine' }[k];
    if (to) { e.preventDefault(); go(to); }
    return;
  }
  const parts = routeOf();
  if (k === 'g') { gAt = Date.now(); return; }
  if (k === '/') { e.preventDefault(); openPalette(); return; }
  if (e.key === '?') { e.preventDefault(); showHelp(); return; }
  if (k === 'c') { e.preventDefault(); go('#start'); return; }
  if (parts[0] === 'waiting' && waitingKey(k, e)) return;
  if (k === 'j' || k === 'k') {
    const items = [...document.querySelectorAll('#view .navable')];
    if (items.length === 0) return;
    e.preventDefault();
    const i = items.indexOf(document.activeElement);
    const next = items[k === 'j' ? Math.min(items.length - 1, i + 1) : Math.max(0, i < 0 ? 0 : i - 1)];
    next.focus();
    next.scrollIntoView({ block: 'nearest' });
  }
  if (e.key === 'Escape' && menuOpen) { menuOpen = false; render(); }
});

// Drawing: a new section is drawn afresh (it rises into place); the same section is morphed in place.
const VIEWS = { home, waiting, start, groups, group, library, record, machine };
let drawn = '';
const offlineBanner = () => (live === 'offline' ? h('div', { class: 'banner warn slim', role: 'alert' }, ic('alert', 'sm'), h('span', { text: 'The Sentinel is not answering. This is what it last said; the page keeps trying.' })) : null);
function render() {
  if (live === 'ended' || !D) return;
  const view = document.getElementById('view');
  const parts = routeOf();
  frame(parts);
  const name = VIEWS[parts[0]] ? parts[0] : 'home';
  const section = name + (name === 'group' ? '/' + parts.slice(1, 3).join('/') : '');
  const built = h('div', { class: 'view view-' + name, key: section }, offlineBanner(), VIEWS[name](parts));
  const current = view.firstElementChild;
  if (current && current.getAttribute('data-k') === section) { morph(current, built); return; }
  const first = !drawn;
  drawn = section;
  view.replaceChildren(built);
  window.scrollTo(0, 0);
  // Keyboard and screen reader users land at the start of the new section.
  if (!first) view.focus({ preventScroll: true });
}
function sessionEnded() {
  if (live === 'ended') return;
  live = 'ended';
  try { sessionStorage.removeItem('aas-console'); } catch (e) { /* gone with the tab */ }
  document.title = 'Session ended · AAS';
  document.body.classList.add('ended');
  document.getElementById('view').replaceChildren(h('div', { class: 'ended-card' }, art('gone'),
    h('h1', { text: 'This console session has ended' }),
    h('p', { text: 'A session lasts 30 minutes, and ends after 10 minutes without use. Open a new one from the terminal:' }),
    h('div', { class: 'cmd' }, h('code', { text: 'aas open' }), copyBtn('aas open', 'Copy the command'))));
}

// Data: asked for every two seconds while the page is in view; drawn again only when something changed.
let asked = 0;
let applied = 0;
async function load() {
  if (live === 'ended') return;
  // Answers can come back out of order: an older one never replaces a newer.
  const n = ++asked;
  try {
    const r = await fetch('/data', { cache: 'no-store', headers: { 'x-aas-session': SID || '' } });
    const text = await r.text();
    if (n < applied) return;
    applied = n;
    const body = JSON.parse(text);
    if (!body.ok) { if (body.signedOut === true) sessionEnded(); else if (live !== 'offline') { live = 'offline'; render(); } return; }
    const was = live;
    live = 'live';
    if (text !== raw || was !== 'live') {
      raw = text;
      const before = D ? new Set(D.projects.flatMap((p) => p.pending.map((r) => p.project.id + '|' + r.id))) : null;
      D = body.data;
      // A request that arrives while the page is open says so, once, with a way straight to it.
      if (before) for (const p of D.projects) for (const r of p.pending) if (!before.has(p.project.id + '|' + r.id)) { const a = askOf(r); toast('New: ' + a[1] + (r.group ? ' \u00b7 ' + r.group : '') + ' in ' + p.project.name, 'new', 9000, () => go(reqHref(p, r))); }
      if (filter !== 'all' && !D.projects.some((p) => p.project.name === filter)) filter = 'all';
      render();
    }
  } catch (e) {
    if (live !== 'offline') { live = 'offline'; render(); }
    if (!D) document.getElementById('view').replaceChildren(h('div', { class: 'page narrow' }, h('div', { class: 'card' }, empty('gone', 'The Sentinel is not answering', 'Is it running? Check with aas status. This page keeps trying.'))));
  }
}

addEventListener('hashchange', () => { menuOpen = false; render(); });
let wide = matchMedia('(min-width: 1080px)').matches;
addEventListener('resize', () => { const w = matchMedia('(min-width: 1080px)').matches; if (w !== wide) { wide = w; render(); } });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') load(); });
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => render());
load();
setInterval(() => { if (document.visibilityState === 'visible') load(); }, 2000);
setInterval(() => {
  tick();
  // A running group's timeline grows as it runs.
  ticks += 1;
  if (ticks % 3 === 0 && D && routeOf()[0] === 'group' && document.querySelector('.tr-bar.live')) render();
}, 1000);
let ticks = 0;
// The skip link moves focus to the content, without changing the section.
document.querySelector('.skip').addEventListener('click', (e) => { e.preventDefault(); document.getElementById('view').focus(); });
`;
