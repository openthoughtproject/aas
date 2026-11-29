/**
 * The console's client, part four: Groups, one group's run, its timeline and what each attempt changed (aas
 * docs/console-plan.md, "Diffs"). A file's text is fetched only when it is opened, and shown as a line diff with the
 * words that changed marked, the unchanged stretches folded away.
 */
export const WORK = String.raw`
const gview = { show: 'all', q: '' };
const GSHOW = [['all', 'All'], ['running', 'Running'], ['needs', 'Needs you'], ['succeeded', 'Succeeded'], ['failed', 'Did not succeed']];
const gkind = (g) => (g.ended ? (g.ended.how === 'succeeded' ? 'succeeded' : 'failed') : g.state === 'needs_you' ? 'needs' : 'running');
function groups() {
  const rows = allGroups().sort((a, b) => (a[1].ended ? 1 : 0) - (b[1].ended ? 1 : 0) || ts(b[1].ended ? b[1].ended.at : b[1].startedAt) - ts(a[1].ended ? a[1].ended.at : a[1].startedAt));
  const words = gview.q.toLowerCase().split(/\s+/).filter(Boolean);
  const list = rows.filter(([p, g]) => (gview.show === 'all' || gkind(g) === gview.show) && words.every((w) => (g.id + ' ' + g.purpose + ' ' + p.project.name).toLowerCase().includes(w)));
  return h('div', { class: 'page' },
    pageHead('Groups', 'Every group of work, running and ended, newest first.', h('a', { class: 'btn primary', href: '#start' }, ic('plus', 'sm'), 'Start work', kbd('C'))),
    rows.length === 0 ? h('div', { class: 'card' }, empty('empty', 'No groups yet', 'Start work, and each group you approve appears here.', h('a', { class: 'btn primary', href: '#start' }, ic('plus', 'sm'), 'Start work'))) : [
      h('div', { class: 'toolbar' },
        h('div', { class: 'chips', role: 'group', 'aria-label': 'Show' }, ...GSHOW.map(([k, t]) => { const n = k === 'all' ? rows.length : rows.filter(([, g]) => gkind(g) === k).length; return h('button', { type: 'button', class: 'fchip', 'aria-pressed': String(gview.show === k), onclick: () => { gview.show = k; render(); } }, t, h('span', { class: 'fchip-n tnum', text: String(n) })); })),
        h('label', { class: 'searchbox' }, ic('search', 'sm'), h('input', { type: 'search', placeholder: 'Find a group', 'aria-label': 'Find a group', value: gview.q, oninput: (e) => { gview.q = e.target.value; render(); } }))),
      list.length === 0 ? h('div', { class: 'card pad dim', text: 'No group matches.' }) : h('div', { class: 'card list' }, ...list.map(([p, g]) => groupRow(p, g)))]);
}

function group(parts) {
  const p = D.projects.find((x) => x.project.name === parts[1]);
  const g = p && p.groups.find((x) => x.id === parts[2]);
  if (!g) return h('div', { class: 'page narrow' }, h('a', { class: 'back-link', href: '#groups' }, ic('back', 'sm'), 'Groups'), h('div', { class: 'card' }, empty('gone', 'That group is not here', 'It may belong to a project this console no longer serves.')));
  const tasks = workTasks(g);
  const done = tasks.filter((t) => t.state === 'succeeded').length;
  const attempts = tasks.flatMap((t) => t.attempts);
  const failed = attempts.filter((a) => a.outcome && a.outcome !== 'succeeded').length;
  const asks = p.pending.filter((r) => r.group === g.id);
  const endAt = g.ended ? ts(g.ended.at) : Date.now();
  const activity = p.record.map((e) => [e, humanize(e)]).filter(([, m]) => m.group === g.id && m.kind !== 'detail' && m.kind !== 'spend').slice(0, 14);
  return h('div', { class: 'page' },
    h('a', { class: 'back-link', href: '#groups' }, ic('back', 'sm'), 'Groups'),
    h('header', { class: 'g-head' },
      h('div', { class: 'g-head-main' },
        h('div', { class: 'g-title' }, h('h1', { class: 'mono', text: g.id }), g.ended ? pill(endTone(g), g.ended.how === 'succeeded' ? 'Succeeded' : STATES[g.ended.how] || g.ended.how) : pill(g.state)),
        h('p', { class: 'g-purpose', text: g.purpose }),
        h('p', { class: 'g-meta' }, chip(p.project.name), g.startedAt ? [h('span', { class: 'dim', text: 'started' }), agoEl(g.startedAt, 'dim')] : null, h('span', { class: 'dim', text: '· ' + (g.completion === 'terminal' ? 'ends when its goals are met' : 'standing, renewed by lease') }))),
      !g.ended ? h('button', { class: 'btn danger', type: 'button', disabled: busy.has('stop'), onclick: () => stopGroup(p, g) }, ic('stop', 'sm'), 'Stop this group') : null),
    asks.length ? h('a', { class: 'callout warn navable', href: reqHref(p, asks[0]) }, h('span', { class: 'callout-ic' }, ic('inbox')), h('span', { class: 'callout-main' }, h('b', { text: asks.length === 1 ? 'This group is waiting for you' : 'This group has ' + asks.length + ' requests waiting for you' }), h('span', { text: askOf(asks[0])[1] + ': ' + vis(firstLine(asks[0].view)) })), h('span', { class: 'btn primary' }, 'Review', ic('arrow', 'sm'))) : null,
    g.ended ? h('div', { class: 'banner ' + endTone(g) }, ic(g.ended.how === 'succeeded' ? 'flag' : 'info'), h('div', {}, h('b', { text: g.ended.how === 'succeeded' ? 'It succeeded: ' + (ENDINGS[g.ended.reason] || g.ended.reason) + '.' : 'It ' + (STATES[g.ended.how] || g.ended.how).toLowerCase() + ': ' + (ENDINGS[g.ended.reason] || String(g.ended.reason).replace(/_/g, ' ')) + '.' }), h('p', {}, 'Ended ', agoEl(g.ended.at), Number.isFinite(ts(g.startedAt)) ? ' after ' + dur(endAt - ts(g.startedAt)) + '.' : '.'))) : null,
    h('div', { class: 'stats' },
      h('div', { class: 'stat' }, h('span', { class: 'stat-l', text: 'Progress' }), h('div', { class: 'stat-row' }, ring(pct(done, tasks.length), 44, endTone(g) === 'bad' ? 'bad' : g.state === 'needs_you' ? 'warn' : endTone(g) === 'ok' ? 'ok' : 'run'), h('span', {}, h('span', { class: 'stat-v tnum', text: done + ' of ' + tasks.length }), h('span', { class: 'stat-s', text: 'tasks done' })))),
      h('div', { class: 'stat' }, h('span', { class: 'stat-l', text: 'Spend' }), h('span', { class: 'stat-v tnum', text: money(g.spent, g.currency) }), g.budget ? [meter(g.spent, g.budget), h('span', { class: 'stat-s', text: 'of ' + money(g.budget, g.currency) + ' · ' + Math.round(pct(g.spent, g.budget)) + '%' })] : h('span', { class: 'stat-s', text: 'No budget set' })),
      h('div', { class: 'stat' }, h('span', { class: 'stat-l', text: g.ended ? 'Took' : 'Running for' }), g.ended ? h('span', { class: 'stat-v tnum', text: Number.isFinite(ts(g.startedAt)) ? dur(endAt - ts(g.startedAt)) : '—' }) : g.startedAt ? sinceEl(g.startedAt, 'stat-v') : h('span', { class: 'stat-v', text: '—' }),
        h('span', { class: 'stat-s' }, g.deadline ? (g.ended ? 'Deadline was ' + full(g.deadline) : ['Deadline in ', untilEl(g.deadline)]) : 'No deadline')),
      h('div', { class: 'stat' }, h('span', { class: 'stat-l', text: 'Attempts' }), h('span', { class: 'stat-v tnum', text: String(attempts.length) }), h('span', { class: 'stat-s ' + (failed ? 'bad-t' : ''), text: failed ? failed + ' did not succeed' : 'None failed' }))),
    g.goals.length ? section('Goals', null, h('div', { class: 'card list' }, ...g.goals.map((x) => h('div', { class: 'goal-row' }, h('span', { class: 'kind accent' }, ic('target', 'sm')), h('span', { class: 'lrow-main' }, h('b', { text: x.statement }), h('span', { class: 'lrow-s' }, x.check ? ['Checked by ', h('code', { text: x.check })] : 'You judge it'))))))
      : null,
    attempts.length ? section('Timeline', h('span', { class: 'legend' }, ...[['ok', 'Succeeded'], ['run', 'Running'], ['bad', 'Failed'], ['warn', 'Blocked']].map(([t, w]) => h('span', { class: 'legend-i' }, h('i', { class: 'tr-key ' + t }), w))), trace(g, tasks)) : null,
    section('Tasks', h('span', { class: 'dim small', text: done + ' of ' + tasks.length + ' done' }), h('ol', { class: 'tasks' }, ...tasks.map((t, i) => taskCard(p, g, t, i)))),
    activity.length ? section('Activity', linkMore('#record', 'Record'), h('ol', { class: 'feed card' }, ...activity.map(([e, m]) => h('li', { class: 'feed-i', key: 'a' + e.seq }, h('span', { class: 'feed-ic ' + m.tone }, ic(m.icon, 'sm')), h('span', { class: 'feed-main' }, h('span', { class: 'feed-t', text: m.text }), h('span', { class: 'feed-s' }, agoEl(e.at))))))) : null);
}
async function stopGroup(p, g) {
  if (busy.size > 0) return;
  const yes = await confirmDialog({ title: 'Stop ' + g.id + '?', text: 'Its attempts stop at once and the group ends. What it already changed stays as it is. Stopping needs no passkey.', yes: 'Stop the group', tone: 'bad', icon: 'stop' });
  if (!yes) return;
  busy.add('stop');
  render();
  try {
    const r = await post('/stop', { project: p.project.id, group: g.id });
    toast(r.ok ? 'Stopped ' + g.id + '.' : r.error.message, r.ok ? 'ok' : 'bad');
  } finally {
    busy.delete('stop');
    load();
  }
}

// The timeline: every attempt as a bar on one clock, from the group's start to its end (or now).
function trace(g, tasks) {
  const rows = tasks.flatMap((t) => t.attempts.map((a) => [t, a]));
  const t0 = Math.min(Number.isFinite(ts(g.startedAt)) ? ts(g.startedAt) : Infinity, ...rows.map(([, a]) => ts(a.startedAt)));
  const t1 = Math.max(g.ended ? ts(g.ended.at) : Date.now(), ...rows.map(([, a]) => (a.endedAt ? ts(a.endedAt) : Date.now())));
  const span = Math.max(1000, t1 - t0);
  const at = (x) => ((x - t0) / span) * 100;
  const short = (ms) => (ms < 60000 ? Math.round(ms / 1000) + ' s' : ms < 3600000 ? Math.round(ms / 60000) + ' min' : (ms / 3600000).toFixed(1).replace(/\.0$/, '') + ' h');
  return h('div', { class: 'trace card', role: 'img', 'aria-label': 'Timeline of ' + plural(rows.length, 'attempt') + ' over ' + dur(span) },
    h('div', { class: 'tr-axis' }, h('span', {}), h('span', { class: 'tr-ticks' }, ...[0, 0.25, 0.5, 0.75, 1].map((f) => h('span', { class: 'tr-tick', style: { left: (f * 100) + '%' }, text: f === 0 ? '0' : '+' + short(span * f) })))),
    ...rows.map(([t, a]) => {
      const end = a.endedAt ? ts(a.endedAt) : Date.now();
      const o = a.outcome ? OUTCOMES[a.outcome] || [a.outcome, 'mute'] : ['Running', 'run'];
      const left = at(ts(a.startedAt));
      const width = Math.max(0.8, at(end) - left);
      return h('div', { class: 'tr-row', key: a.id },
        h('span', { class: 'tr-label' }, h('span', { class: 'tr-name', text: shortTask(t.id) }), a.number > 1 ? h('span', { class: 'tr-n', text: '#' + a.number }) : null),
        h('span', { class: 'tr-lane' },
          h('span', { class: 'tr-bar ' + o[1] + (a.outcome ? '' : ' live'), style: { left: left.toFixed(3) + '%', width: width.toFixed(3) + '%' }, tabindex: '0', 'data-tip': shortTask(t.id) + ' #' + a.number + ' · ' + o[0] + ' · ' + dur(end - ts(a.startedAt)) + ' · ' + money(a.spent, g.currency) },
            h('span', { class: 'tr-dur tnum', text: short(end - ts(a.startedAt)) }))));
    }));
}

function taskCard(p, g, t, i) {
  const tone = stepTone(t.state);
  return h('li', { class: 'task ' + tone, key: t.id },
    h('span', { class: 'task-node' }, t.state === 'succeeded' ? ic('check', 'sm') : t.state === 'failed' ? ic('x', 'sm') : t.state === 'active' ? h('i', { class: 'live-dot' }) : h('span', { class: 'tnum', text: String(i + 1) })),
    h('div', { class: 'task-body' },
      h('div', { class: 'task-head' }, h('b', { class: 'task-name', text: shortTask(t.id) }), t.id.startsWith('plan-') ? h('span', { class: 'tag', text: 'Planning' }) : null, pill(t.state)),
      h('p', { class: 'task-purpose', text: t.purpose }),
      t.attempts.length ? h('div', { class: 'atts' }, ...t.attempts.map((a) => attemptRow(p, g, a))) : h('p', { class: 'dim small', text: t.state === 'proposed' ? 'Not started yet.' : 'No attempt yet.' })));
}
function attemptRow(p, g, a) {
  const o = a.outcome ? OUTCOMES[a.outcome] || [a.outcome, 'mute'] : ['Running', 'run'];
  const files = a.changes.filter((c) => c.change !== 'unexamined');
  return h('div', { class: 'att', key: a.id },
    h('div', { class: 'att-head' },
      h('span', { class: 'att-n', text: 'Attempt ' + a.number }), pill(o[1], o[0]),
      h('span', { class: 'att-meta', 'data-tip': 'Started ' + full(a.startedAt) }, ic('clock', 'sm'), a.endedAt ? h('span', { class: 'tnum', text: dur(ts(a.endedAt) - ts(a.startedAt)) }) : sinceEl(a.startedAt)),
      h('span', { class: 'att-meta' }, ic('coins', 'sm'), h('span', { class: 'tnum', text: money(a.spent, g.currency) })),
      files.length ? h('span', { class: 'att-meta' }, ic('file', 'sm'), plural(files.length, 'file') + ' changed') : null),
    a.changes.length ? changeList(p, a) : null);
}

// What an attempt changed: each file opens to its diff.
const diffs = new Map();
const opened = new Set();
const unfolded = new Set();
function diffLines(a, b) {
  const x = a === null ? [] : a.split('\n');
  const y = b === null ? [] : b.split('\n');
  if (x.length * y.length > 4000000) return null;
  const L = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1));
  for (let i = x.length - 1; i >= 0; i -= 1) for (let j = y.length - 1; j >= 0; j -= 1) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0;
  let j = 0;
  let o = 0;
  let n = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) { o += 1; n += 1; out.push({ k: 'same', t: x[i], o, n }); i += 1; j += 1; }
    else if (i < x.length && (j === y.length || L[i + 1][j] >= L[i][j + 1])) { o += 1; out.push({ k: 'del', t: x[i], o, n: null }); i += 1; }
    else { n += 1; out.push({ k: 'add', t: y[j], o: null, n }); j += 1; }
  }
  // A run of removed lines followed by added ones: pair them, so the words that changed can be marked.
  for (let s = 0; s < out.length;) {
    if (out[s].k !== 'del') { s += 1; continue; }
    let e = s;
    while (e < out.length && out[e].k === 'del') e += 1;
    let f = e;
    while (f < out.length && out[f].k === 'add') f += 1;
    for (let q = 0; q < Math.min(e - s, f - e); q += 1) { out[s + q].pair = out[e + q].t; out[e + q].pair = out[s + q].t; }
    s = Math.max(e, f);
  }
  return out;
}
// A failure is shown but never kept, and the text of a file an attempt is still writing is asked for afresh.
async function openDiff(p, a, c, key) {
  let r;
  try { r = await post('/diff', { project: p.project.id, attempt: a.id, path: c.path }); } catch (e) { r = { ok: false, error: { message: 'The Sentinel did not answer. Close and open the file to try again.' } }; }
  diffs.set(key, r.ok ? { rows: diffLines(r.data.before, r.data.after), live: !a.endedAt } : { error: r.error.message });
  render();
}
function changeList(p, a) {
  const files = a.changes.filter((c) => c.change !== 'unexamined');
  const left = a.changes.find((c) => c.change === 'unexamined');
  const by = (k) => files.filter((c) => c.change === k).length;
  return h('div', { class: 'files' },
    files.length ? h('div', { class: 'files-head' }, h('span', { text: plural(files.length, 'file') + ' changed' }), by('added') ? h('span', { class: 'fkind added', text: by('added') + ' added' }) : null, by('modified') ? h('span', { class: 'fkind modified', text: by('modified') + ' changed' }) : null, by('removed') ? h('span', { class: 'fkind removed', text: by('removed') + ' removed' }) : null) : null,
    ...files.map((c) => fileDiff(p, a, c)),
    left ? h('p', { class: 'note' }, ic('info', 'sm'), h('span', { text: plural(left.count, 'more file was', 'more files were') + ' not looked at (over the limit, unreadable, or changing as it looked), so this list may not be whole.' })) : null);
}
function fileDiff(p, a, c) {
  const key = p.project.id + '|' + a.id + '|' + c.path;
  const isOpen = opened.has(key);
  const d = diffs.get(key);
  const cut = c.path.lastIndexOf('/');
  const rows = d && d.rows;
  const adds = rows ? rows.filter((x) => x.k === 'add').length : 0;
  const dels = rows ? rows.filter((x) => x.k === 'del').length : 0;
  return h('div', { class: 'fdiff' + (isOpen ? ' open' : ''), key },
    h('button', { class: 'fhead', type: 'button', 'aria-expanded': String(isOpen), onclick: () => { if (isOpen) opened.delete(key); else { opened.add(key); if (c.text && (!d || d.error || d.live)) { diffs.delete(key); openDiff(p, a, c, key); } } render(); } },
      ic('chev', 'sm fchev'), ic('file', 'sm dim'),
      h('span', { class: 'fpath' }, h('span', { class: 'fdir', text: vis(c.path.slice(0, cut + 1)) }), h('span', { class: 'fname', text: vis(c.path.slice(cut + 1)) })),
      rows ? h('span', { class: 'fstat tnum' }, h('span', { class: 'add-t', text: '+' + adds }), h('span', { class: 'del-t', text: '−' + dels }), h('span', { class: 'fbar', 'aria-hidden': 'true' }, ...Array.from({ length: 5 }, (_, i) => h('i', { class: i < Math.round((adds / Math.max(1, adds + dels)) * 5) ? 'a' : 'd' })))) : null,
      h('span', { class: 'fkind ' + c.change, text: c.change })),
    isOpen ? h('div', { class: 'fbody' }, !c.text ? h('p', { class: 'fnote', text: 'Not text, or too large to show.' }) : !d ? h('p', { class: 'fnote' }, h('span', { class: 'spin' }), 'Loading…') : d.error ? h('p', { class: 'fnote bad-t', text: d.error }) : !rows ? h('p', { class: 'fnote', text: 'Too large to show line by line.' }) : diffTable(key, rows)) : null);
}
const CONTEXT = 3;
const MAX_ROWS = 4000;
function diffTable(key, rows) {
  const out = [];
  for (let i = 0, gap = 0; i < rows.length;) {
    if (rows[i].k !== 'same') { out.push(rows[i]); i += 1; continue; }
    let j = i;
    while (j < rows.length && rows[j].k === 'same') j += 1;
    const head = i === 0 ? 0 : CONTEXT;
    const tail = j === rows.length ? 0 : CONTEXT;
    const gk = key + '#' + gap;
    gap += 1;
    if (j - i > head + tail + 1 && !unfolded.has(gk)) out.push(...rows.slice(i, i + head), { k: 'gap', count: j - i - head - tail, gk }, ...rows.slice(j - tail, j));
    else out.push(...rows.slice(i, j));
    i = j;
  }
  return h('div', { class: 'dtable' }, ...out.slice(0, MAX_ROWS).map((x) => {
    if (x.k === 'gap') return h('button', { class: 'drow gap', type: 'button', onclick: () => { unfolded.add(x.gk); render(); } }, h('span', { class: 'dgap' }, ic('expand', 'sm'), 'Show ' + plural(x.count, 'unchanged line')));
    return h('div', { class: 'drow ' + x.k }, h('span', { class: 'dno tnum', text: x.o === null ? '' : String(x.o) }), h('span', { class: 'dno tnum', text: x.n === null ? '' : String(x.n) }), h('span', { class: 'dsign', 'aria-hidden': 'true', text: x.k === 'add' ? '+' : x.k === 'del' ? '−' : '' }), h('span', { class: 'dcode' }, ...marked(x)));
  }), out.length > MAX_ROWS ? h('p', { class: 'fnote', text: 'Showing the first ' + MAX_ROWS + ' lines.' }) : null);
}
// The words that changed in a paired line: what lies between the parts both versions share. Compared as they are
// (an invisible character that changed is marked), by whole characters, and shown through vis.
function marked(x) {
  if (x.pair === undefined || x.k === 'same') return [x.t || ' '];
  const t = Array.from(x.t);
  const other = Array.from(x.pair);
  let a = 0;
  while (a < t.length && a < other.length && t[a] === other[a]) a += 1;
  let b = 0;
  while (b < t.length - a && b < other.length - a && t[t.length - 1 - b] === other[other.length - 1 - b]) b += 1;
  if (a + b === 0 || a + b >= t.length) return [x.t || ' '];
  return [t.slice(0, a).join(''), h('mark', { text: t.slice(a, t.length - b).join('') }), t.slice(t.length - b).join('')];
}
`;
