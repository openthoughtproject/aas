/**
 * The console's client, part three: Home, Waiting and Start work (aas docs/console-plan.md). What waits for the person
 * leads; the words a passkey signs are always shown in full, exactly as they are signed.
 */
export const VIEWS = String.raw`
const pageHead = (title, sub, ...right) => h('header', { class: 'page-head' }, h('div', { class: 'page-head-main' }, h('h1', { text: title }), sub ? h('p', { class: 'sub', text: sub }) : null), right.length ? h('div', { class: 'page-head-side' }, ...right) : null);
const section = (title, more, ...kids) => h('section', { class: 'sec' }, h('div', { class: 'sec-head' }, h('h2', { class: 'sec-t', text: title }), more || null), ...kids);
const linkMore = (href, text) => h('a', { class: 'more-link', href }, text, ic('arrow', 'sm'));

// Home: what needs the person, what is running, and what just happened.
function home() {
  const ps = shown();
  const pend = allPending();
  const groups = allGroups();
  const running = groups.filter(([, g]) => !g.ended);
  const ended = groups.filter(([, g]) => g.ended).sort((a, b) => ts(b[1].ended.at) - ts(a[1].ended.at)).slice(0, 5);
  const spent = spentDay(ps);
  const calls = callsDay(ps);
  const nCalls = calls.reduce((a, b) => a + b, 0);
  const activeTasks = running.reduce((n, [, g]) => n + g.tasks.filter((t) => t.state === 'active').length, 0);
  const n = pend.length;
  const feed = ps.flatMap((p) => p.record.map((e) => [p, e, humanize(e)])).filter(([, , m]) => m.kind !== 'detail' && m.kind !== 'spend').sort((a, b) => ts(b[1].at) - ts(a[1].at) || b[1].seq - a[1].seq).slice(0, 9);
  return h('div', { class: 'page home' },
    h('header', { class: 'hero' },
      h('p', { class: 'eyebrow', text: new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }) }),
      h('h1', { class: 'hero-t' }, n > 0 ? [h('span', { class: 'hero-n tnum', text: String(n) }), n === 1 ? ' decision needs you.' : ' decisions need you.'] : running.length > 0 ? 'All clear. Work is running.' : 'All clear.'),
      h('p', { class: 'hero-s', text: plural(running.length, 'group') + ' running · ' + spent.map(([c, v]) => money(v, c)).join(' and ') + ' spent in the last 24 hours · ' + plural(ps.length, 'project') })),
    h('div', { class: 'kpis' },
      h('a', { class: 'kpi navable' + (n > 0 ? ' warn' : ''), href: '#waiting' }, h('span', { class: 'kpi-l' }, ic('inbox', 'sm'), 'Waiting'), h('span', { class: 'kpi-v tnum', text: String(n) }), h('span', { class: 'kpi-s' }, n > 0 ? ['Oldest ', agoEl(pend[0][1].requestedAt)] : 'Nothing needs you')),
      h('a', { class: 'kpi navable', href: '#groups' }, h('span', { class: 'kpi-l' }, ic('layers', 'sm'), 'Running'), h('span', { class: 'kpi-v tnum', text: String(running.length) }), h('span', { class: 'kpi-s', text: plural(activeTasks, 'task') + ' working now' })),
      h('a', { class: 'kpi navable', href: '#record' }, h('span', { class: 'kpi-l' }, ic('coins', 'sm'), 'Spent, 24 h'), h('span', { class: 'kpi-v tnum', text: money(spent[0][1], spent[0][0]) }), h('span', { class: 'kpi-spark' }, spark(calls, 120, 28)), h('span', { class: 'kpi-s', text: plural(nCalls, 'model call') + (spent.length > 1 ? ' · and ' + spent.slice(1).map(([c, v]) => money(v, c)).join(', ') : '') })),
      h('a', { class: 'kpi navable', href: '#machine' }, h('span', { class: 'kpi-l' }, ic('shieldCheck', 'sm'), 'Sentinel'), h('span', { class: 'kpi-v kpi-ok' }, h('i', { class: 'dot ' + (live === 'live' ? 'ok pulse' : 'warn') }), live === 'live' ? 'Guarding' : 'Not answering'), h('span', { class: 'kpi-s', text: (D.machine.isolation === 'standard' ? 'Standard' : 'Basic') + ' mode · Laya ' + (D.machine.engine ? 'on' : 'off') }))),
    h('div', { class: 'home-grid' },
      h('div', { class: 'home-main' },
        n > 0 ? section('Needs you', linkMore('#waiting', n > 4 ? 'All ' + n : 'Decide'), h('div', { class: 'card list' }, ...pend.slice(0, 4).map(([p, r]) => {
          const a = askOf(r);
          return h('a', { class: 'lrow navable', href: reqHref(p, r), key: p.project.id + r.id }, h('span', { class: 'kind ' + a[2] }, ic(a[0], 'sm')),
            h('span', { class: 'lrow-main' }, h('span', { class: 'lrow-t' }, h('b', { text: a[1] }), r.group ? h('span', { class: 'mono dim', text: r.group }) : null), h('span', { class: 'lrow-s', text: vis(firstLine(r.view)) })),
            h('span', { class: 'lrow-side' }, chip(p.project.name), agoEl(r.requestedAt, 'dim small')), ic('chev', 'sm chev'));
        }))) : null,
        section('Running now', running.length ? linkMore('#groups', 'All groups') : null, running.length === 0
          ? h('div', { class: 'card calm-card' }, h('span', { class: 'calm-ic' }, ic('play')), h('div', { class: 'calm-main' }, h('b', { text: 'Nothing is running.' }), h('p', { text: 'Describe a goal and the agent plans it. Nothing runs until you approve.' })), h('a', { class: 'btn primary', href: '#start' }, ic('plus', 'sm'), 'Start work', kbd('C')))
          : h('div', { class: 'runs' }, ...running.map(([p, g]) => runCard(p, g)))),
        ended.length ? section('Ended recently', linkMore('#groups', 'All groups'), h('div', { class: 'card list' }, ...ended.map(([p, g]) => groupRow(p, g)))) : null),
      h('aside', { class: 'home-side' },
        section('Activity', linkMore('#record', 'Record'), feed.length === 0 ? h('div', { class: 'card pad dim', text: 'Nothing has happened yet.' })
          : h('ol', { class: 'feed card' }, ...feed.map(([p, e, m]) => h('li', { class: 'feed-i', key: p.project.id + e.seq }, h('span', { class: 'feed-ic ' + m.tone }, ic(m.icon, 'sm')),
            h('span', { class: 'feed-main' }, h('span', { class: 'feed-t', text: m.text }), h('span', { class: 'feed-s' }, h('span', { text: p.project.name }), ' · ', agoEl(e.at))))))))));
}

function runCard(p, g) {
  const tasks = workTasks(g);
  const done = tasks.filter((t) => t.state === 'succeeded').length;
  const active = tasks.find((t) => t.state === 'active');
  const att = active && active.attempts[active.attempts.length - 1];
  return h('a', { class: 'runcard navable', href: groupHref(p, g), key: p.project.id + g.id },
    h('div', { class: 'run-head' },
      h('span', { class: 'run-ring' }, ring(pct(done, tasks.length), 40, g.state === 'needs_you' ? 'warn' : 'run'), h('span', { class: 'run-ring-t tnum', text: done + '/' + tasks.length })),
      h('span', { class: 'run-id' }, h('span', { class: 'run-name mono', text: g.id }), h('span', { class: 'run-sub' }, chip(p.project.name), g.startedAt ? h('span', { class: 'run-time', 'data-tip': 'Running for' }, ic('clock', 'sm'), sinceEl(g.startedAt)) : null)),
      pill(g.state)),
    h('p', { class: 'run-purpose', text: g.purpose }),
    h('div', { class: 'steps', role: 'img', 'aria-label': done + ' of ' + tasks.length + ' tasks done' }, ...tasks.map((t) => h('span', { class: 'step ' + stepTone(t.state), 'data-tip': shortTask(t.id) + ': ' + (STATES[t.state] || t.state) }))),
    h('div', { class: 'run-foot' },
      active ? h('span', { class: 'run-now' }, h('i', { class: 'live-dot' }), h('span', { text: 'Now ' }), h('b', { text: shortTask(active.id) }), att ? [h('span', { class: 'dim', text: att.number > 1 ? ' · try ' + att.number + ' · ' : ' · ' }), sinceEl(att.startedAt, 'dim')] : null)
        : g.state === 'needs_you' ? h('span', { class: 'run-now warn-t' }, ic('inbox', 'sm'), 'Waiting for your decision')
          : h('span', { class: 'run-now dim', text: done + ' of ' + tasks.length + ' tasks done' }),
      h('span', { class: 'run-spend', 'data-tip': money(g.spent, g.currency) + (g.budget ? ' of ' + money(g.budget, g.currency) + ' spent' : ' spent') }, h('span', { class: 'tnum small', text: num(g.spent).toFixed(2) + (g.budget ? ' / ' + money(g.budget, g.currency) : ' ' + g.currency) }), g.budget ? meter(g.spent, g.budget) : null)));
}

function groupRow(p, g) {
  const tasks = workTasks(g);
  const done = tasks.filter((t) => t.state === 'succeeded').length;
  const tone = endTone(g);
  const why = g.ended ? (g.ended.how === 'succeeded' ? 'Succeeded' : (STATES[g.ended.how] || g.ended.how) + ': ' + (ENDINGS[g.ended.reason] || String(g.ended.reason).replace(/_/g, ' '))) : STATES[g.state] || g.state;
  return h('a', { class: 'grow navable', href: groupHref(p, g), key: p.project.id + g.id },
    h('span', { class: 'gicon ' + tone }, ic(g.ended ? (g.ended.how === 'succeeded' ? 'check' : 'x') : g.state === 'needs_you' ? 'inbox' : 'play', 'sm')),
    h('span', { class: 'grow-main' },
      h('span', { class: 'grow-top' }, h('span', { class: 'mono strong', text: g.id }), chip(p.project.name)),
      h('span', { class: 'grow-purpose', text: g.purpose }),
      h('span', { class: 'grow-meta' }, h('span', { class: 'tone-' + tone, text: why }), ' · ', agoEl(g.ended ? g.ended.at : g.startedAt))),
    h('span', { class: 'grow-tasks', 'data-tip': done + ' of ' + tasks.length + ' tasks done' }, h('span', { class: 'tdots' }, ...tasks.slice(0, 12).map((t) => h('i', { class: 'tdot ' + stepTone(t.state) }))), h('span', { class: 'tnum small dim', text: done + '/' + tasks.length })),
    h('span', { class: 'grow-spend' }, h('span', { class: 'tnum small', text: money(g.spent, g.currency) }), g.budget ? meter(g.spent, g.budget) : null),
    ic('chev', 'sm chev'));
}

// Waiting: an inbox. On a wide screen, the list and the chosen request side by side; on a phone, one then the other.
function waiting(parts) {
  const all = allPending();
  for (const id of [...picked]) if (!all.some(([, r]) => r.id === id)) picked.delete(id);
  const chosen = all.filter(([, r]) => picked.has(r.id));
  // The chosen requests are decided together only from the review, where each is shown in full.
  const reviewing = parts[1] === '~chosen' && chosen.length > 0;
  // On a wide screen the oldest request opens by itself, pinned in the address: if it is decided or withdrawn, the
  // page says so rather than putting another request where the person was reading (security review, 2026-11-28).
  if (wide && !reviewing && !parts[1] && all.length > 0) { history.replaceState(null, '', reqHref(all[0][0], all[0][1])); return waiting(routeOf()); }
  const sel = !reviewing && parts[1] ? all.find(([p, r]) => p.project.name === parts[1] && r.id === parts[2]) : null;
  const cur = reviewing ? null : sel || null;
  if (all.length === 0) {
    return h('div', { class: 'page narrow' }, pageHead('Waiting for you', null),
      h('div', { class: 'card' }, empty('clear', 'Nothing needs you', 'New requests appear here the moment an agent asks, and their count shows in the tab’s title.', h('a', { class: 'btn', href: '#start' }, ic('plus', 'sm'), 'Start work'))));
  }
  const list = h('div', { class: 'inbox-list' },
    h('div', { class: 'inbox-tools' },
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: chosen.length === all.length, 'aria-label': 'Choose all', onchange: (e) => { for (const [, r] of all) { if (e.target.checked) picked.add(r.id); else picked.delete(r.id); } render(); } }), h('span', { text: chosen.length ? chosen.length + ' chosen' : plural(all.length, 'request') })),
      h('span', { class: 'inbox-keys' }, kbd('J'), kbd('K'), h('span', { text: 'move' }), kbd('X'), h('span', { text: 'choose' }))),
    h('div', { class: 'ritems', role: 'list' }, ...all.map(([p, r]) => reqItem(p, r, Boolean(cur) && cur[1].id === r.id && cur[0].project.id === p.project.id))));
  const bar = chosen.length > 0 && !reviewing ? h('div', { class: 'batch', role: 'region', 'aria-label': 'Chosen requests' },
    h('span', { class: 'batch-n' }, h('b', { class: 'tnum', text: String(chosen.length) }), ' chosen'),
    h('span', { class: 'batch-s', text: 'Read them together, then decide' }),
    h('button', { class: 'btn ghost', type: 'button', onclick: () => { picked.clear(); render(); } }, 'Clear'),
    h('a', { class: 'btn primary', href: '#waiting/~chosen' }, 'Review ' + chosen.length, ic('arrow', 'sm'))) : null;
  return h('div', { class: 'page wide-page' },
    pageHead('Waiting for you', 'Each request is shown exactly as your passkey signs it. Read it, then decide.'),
    h('div', { class: 'inbox' + (sel || reviewing ? ' has-sel' : '') }, list, reviewing ? batchDetail(chosen) : cur ? reqDetail(cur[0], cur[1]) : h('div', { class: 'rdetail placeholder' }, parts[1] && parts[1] !== '~chosen' ? empty('clear', 'That request is no longer waiting', 'It was decided or withdrawn. Choose another from the list.') : empty('empty', 'Choose a request to read it', null))),
    bar);
}
function reqItem(p, r, isCur) {
  const a = askOf(r);
  return h('div', { class: 'ritem' + (isCur ? ' cur' : '') + (picked.has(r.id) ? ' picked' : '') + (leaving.has(p.project.id + '|' + r.id) ? ' leaving' : ''), role: 'listitem', key: p.project.id + '|' + r.id },
    h('label', { class: 'ritem-check' }, h('input', { type: 'checkbox', checked: picked.has(r.id), 'aria-label': 'Choose ' + a[1] + (r.group ? ' for ' + r.group : '') + ' in ' + p.project.name, onchange: (e) => { if (e.target.checked) picked.add(r.id); else picked.delete(r.id); render(); } })),
    h('a', { class: 'ritem-a', href: reqHref(p, r), 'aria-current': isCur ? 'true' : null },
      h('span', { class: 'kind ' + a[2] }, ic(a[0], 'sm')),
      h('span', { class: 'ritem-main' },
        h('span', { class: 'ritem-t' }, h('b', { text: a[1] }), r.group ? h('span', { class: 'mono dim', text: r.group }) : null, agoEl(r.requestedAt, 'ritem-age')),
        h('span', { class: 'ritem-s', text: vis(firstLine(r.view)) }),
        h('span', { class: 'ritem-p' }, chip(p.project.name)))));
}
const signedDoc = (r, label) => h('section', { class: 'signed', 'aria-label': label },
  h('div', { class: 'signed-head' }, ic('fp', 'sm'), h('span', { text: label }), h('span', { class: 'signed-hash mono', 'data-tip': 'Request hash ' + r.requestHash, text: r.requestHash.slice(0, 12) })),
  h('div', { class: 'signed-body' }, ...r.view.split('\n').map((l, i) => h('p', { class: i === 0 ? 'signed-q' : '', text: l || '\u00A0' }))));
function batchDetail(chosen) {
  const projects = new Set(chosen.map(([p]) => p.project.id)).size;
  const waitingOn = (d) => chosen.some(([p, r]) => busy.has(d + ':' + p.project.id + '|' + r.id));
  return h('article', { class: 'rdetail', key: 'detail-chosen', 'aria-labelledby': 'rd-t' },
    h('a', { class: 'back-link only-narrow', href: '#waiting' }, ic('back', 'sm'), 'All requests'),
    h('header', { class: 'rd-head' }, h('span', { class: 'kind lg accent' }, ic('list')),
      h('div', { class: 'rd-head-main' }, h('h2', { class: 'rd-t', id: 'rd-t', text: plural(chosen.length, 'request') + ' to decide together' }), h('p', { class: 'rd-meta dim', text: projects > 1 ? 'One Touch ID for each of ' + projects + ' projects' : 'One Touch ID for all of them' }))),
    h('p', { class: 'rd-hint' }, ic('info', 'sm'), h('span', { text: 'Your passkey signs every one of these, exactly as shown. Read each before you decide.' })),
    ...chosen.map(([p, r], i) => h('div', { class: 'batch-item', key: p.project.id + '|' + r.id },
      h('div', { class: 'batch-item-h' }, h('span', { class: 'tnum dim', text: (i + 1) + ' of ' + chosen.length }), h('b', { text: askOf(r)[1] }), r.group ? h('span', { class: 'mono dim', text: r.group }) : null, chip(p.project.name),
        h('button', { class: 'icon-btn sm', type: 'button', 'aria-label': 'Leave this one out', 'data-tip': 'Leave this one out', onclick: () => { picked.delete(r.id); if (picked.size === 0) go('#waiting'); else render(); } }, ic('x', 'sm'))),
      signedDoc(r, 'What your passkey signs'))),
    h('div', { class: 'rd-actions' },
      h('a', { class: 'btn ghost lg', href: '#waiting' }, 'Back'),
      h('button', { class: 'btn lg' + (waitingOn('deny') ? ' is-busy' : ''), type: 'button', disabled: busy.size > 0, onclick: () => decideOn(chosen, 'deny') }, ic('x', 'sm'), waitingOn('deny') ? 'Waiting for Touch ID…' : 'Deny ' + chosen.length, kbd('D')),
      h('button', { class: 'btn primary lg seal' + (waitingOn('approve') ? ' is-busy' : ''), type: 'button', disabled: busy.size > 0, onclick: () => decideOn(chosen, 'approve') }, ic('fp'), waitingOn('approve') ? 'Waiting for Touch ID…' : h('span', {}, 'Approve ' + chosen.length + ' ', h('span', { class: 'wide-only', text: 'with Touch ID' })), kbd('A'))));
}
function reqDetail(p, r) {
  const a = askOf(r);
  const key = p.project.id + '|' + r.id;
  const waitingOn = (d) => busy.has(d + ':' + key);
  return h('article', { class: 'rdetail', key: 'detail-' + key, 'aria-labelledby': 'rd-t' },
    h('a', { class: 'back-link only-narrow', href: '#waiting' }, ic('back', 'sm'), 'All requests'),
    h('header', { class: 'rd-head' },
      h('span', { class: 'kind lg ' + a[2] }, ic(a[0])),
      h('div', { class: 'rd-head-main' }, h('h2', { class: 'rd-t', id: 'rd-t', text: a[1] + (r.group ? ' · ' + r.group : '') }), h('p', { class: 'rd-meta' }, chip(p.project.name), h('span', { class: 'dim', text: 'asked' }), agoEl(r.requestedAt, 'dim')))),
    signedDoc(r, 'Exactly what your passkey signs'),
    h('p', { class: 'rd-hint' }, ic('info', 'sm'), h('span', { text: a[3] })),
    h('div', { class: 'rd-actions' },
      h('button', { class: 'btn lg' + (waitingOn('deny') ? ' is-busy' : ''), type: 'button', disabled: busy.size > 0, onclick: () => decideOn([[p, r]], 'deny') }, ic('x', 'sm'), waitingOn('deny') ? 'Waiting for Touch ID…' : 'Deny', kbd('D')),
      h('button', { class: 'btn primary lg seal' + (waitingOn('approve') ? ' is-busy' : ''), type: 'button', disabled: busy.size > 0, onclick: () => decideOn([[p, r]], 'approve') }, ic('fp'), waitingOn('approve') ? 'Waiting for Touch ID…' : h('span', {}, 'Approve ', h('span', { class: 'wide-only', text: 'with Touch ID' })), kbd('A'))),
    h('p', { class: 'rd-foot mono' }, h('span', { text: 'Request ' + r.id }), copyBtn(r.requestHash, 'Copy the request hash')));
}
function waitingKey(k, e) {
  const all = allPending();
  if (all.length === 0) return false;
  const parts = routeOf();
  const chosen = all.filter(([, r]) => picked.has(r.id));
  if (parts[1] === '~chosen' && chosen.length > 0) {
    if ((k === 'a' || k === 'd') && !e.repeat) { e.preventDefault(); decideOn(chosen, k === 'a' ? 'approve' : 'deny'); return true; }
    if (e.key === 'Escape') { go('#waiting'); return true; }
    return false;
  }
  const at = all.findIndex(([p, r]) => p.project.name === parts[1] && r.id === parts[2]);
  const i = Math.max(0, at);
  const cur = all[i];
  if (k === 'j' || k === 'k') {
    e.preventDefault();
    const next = all[k === 'j' ? (at < 0 && !wide ? 0 : Math.min(all.length - 1, i + 1)) : Math.max(0, i - 1)];
    go(reqHref(next[0], next[1]));
    return true;
  }
  const onPage = !document.activeElement || document.activeElement === document.body || document.activeElement.id === 'view';
  if (k === 'Enter' && at < 0 && onPage) { e.preventDefault(); go(reqHref(cur[0], cur[1])); return true; }
  if (k === 'x') { e.preventDefault(); if (picked.has(cur[1].id)) picked.delete(cur[1].id); else picked.add(cur[1].id); render(); return true; }
  // A decision by key only on the request in full view, never on others chosen behind it, and never a held key.
  if ((k === 'a' || k === 'd') && at >= 0) {
    e.preventDefault();
    if (!e.repeat) decideOn([cur], k === 'a' ? 'approve' : 'deny');
    return true;
  }
  if (e.key === 'Escape' && picked.size) { picked.clear(); render(); return true; }
  return false;
}
// One decision on the chosen requests: one Touch ID for each project they are in, each project checking its own.
async function decideOn(entries, decision) {
  if (busy.size > 0 || entries.length === 0) return;
  const all = allPending();
  const after = all.find(([p, r]) => !entries.some(([q, x]) => q.project.id === p.project.id && x.id === r.id));
  const keys = entries.map(([p, r]) => decision + ':' + p.project.id + '|' + r.id);
  for (const k of keys) busy.add(k);
  render();
  let done = 0;
  try {
    const byProject = new Map();
    for (const [p, r] of entries) { if (!byProject.has(p.project.id)) byProject.set(p.project.id, []); byProject.get(p.project.id).push(r); }
    for (const [project, rs] of byProject) {
      // The hashes of exactly what was shown: the project gives a challenge only if each request is still that.
      const c = await post('/challenge', { project, requestIds: rs.map((r) => r.id), requestHashes: rs.map((r) => r.requestHash), decision });
      if (!c.ok) { toast(c.error.message, 'bad'); continue; }
      const proof = await passkey(c.data);
      const r = await post('/decide', { project, requestIds: rs.map((x) => x.id), decision, ...proof });
      if (!r.ok) { toast(r.error.message, 'bad'); continue; }
      done += rs.length;
      for (const x of rs) { picked.delete(x.id); leaving.add(project + '|' + x.id); }
    }
    if (done > 0) toast((decision === 'approve' ? 'Approved ' : 'Denied ') + plural(done, 'request') + '.', decision === 'approve' ? 'ok' : 'info');
  } catch (e) {
    toast('Not decided: the passkey was not used.', 'bad');
  } finally {
    for (const k of keys) busy.delete(k);
    const parts = routeOf();
    if (done > 0 && parts[0] === 'waiting' && parts[1]) location.hash = parts[1] === '~chosen' || !after ? '#waiting' : reqHref(after[0], after[1]);
    render();
    setTimeout(() => load().then(() => { leaving.clear(); render(); }), done > 0 ? 200 : 0);
  }
}

// Starting work: a goal the agent plans, or a group written in aas.yaml. Nothing runs until you approve what comes up
// on Waiting, word for word.
const startForm = { project: null, mode: 'goal', goal: '', group: null, hours: 2, budget: '5.00' };
const HOURS = [1, 2, 4, 8];
const BUDGETS = ['1.00', '5.00', '20.00', '50.00'];
function start() {
  const ps = D.projects;
  const head = pageHead('Start work', 'Say what you want done. You read exactly what will run, and approve it with Touch ID, before anything starts.');
  if (ps.length === 0) return h('div', { class: 'page narrow' }, head, h('div', { class: 'card' }, empty('empty', 'No project yet', 'Run aas init in a project folder, and it appears here.')));
  if (!ps.some((p) => p.project.id === startForm.project)) startForm.project = (ps.find((p) => p.project.name === filter) || ps.find((p) => p.project.agent) || ps[0]).project.id;
  const p = ps.find((x) => x.project.id === startForm.project);
  const written = p.project.written;
  if (startForm.mode === 'group' && written.length === 0) startForm.mode = 'goal';
  if (startForm.mode === 'group' && !written.some((g) => g.id === startForm.group)) startForm.group = written[0].id;
  const set = (k, v) => { startForm[k] = v; render(); };
  const goal = startForm.goal.trim();
  const wg = written.find((g) => g.id === startForm.group);
  const why = !p.project.agent ? 'This project has no agent named: run aas setup.' : startForm.mode === 'goal' && !/\s/.test(goal) ? 'Write the goal as a sentence.' : startForm.mode === 'goal' && !/^\d+(\.\d{1,2})?$/.test(startForm.budget.trim()) ? 'Give the budget as an amount, like 5.00.' : null;
  const agent = p.project.agent;
  const steps = startForm.mode === 'goal' ? [
    ['fp', 'You approve the start', 'With Touch ID, on Waiting'],
    ['sparkle', (agent ? agent.name : 'The agent') + ' writes a plan', agent ? 'On ' + agent.model : 'No agent named yet'],
    ['fp', 'You approve the plan', 'Every task, word for word'],
    ['play', 'The work runs', 'Up to ' + plural(startForm.hours, 'hour') + ' and ' + money(startForm.budget, 'USD') + ', inside the project’s permissions'],
    ['scale', 'You judge the result', D.machine.engine ? 'Checks run first; Laya gives a second opinion' : 'Checks run first, where the goal has one'],
  ] : [
    ['fp', 'You approve the start', 'With Touch ID, on Waiting'],
    ['play', 'Its tasks run as written', wg ? plural(wg.hours, 'hour') + ' · ' + wg.budget : ''],
    ['scale', 'You judge the result', 'Checks run first, where a goal has one'],
  ];
  return h('div', { class: 'page start' }, head,
    h('div', { class: 'start-grid' },
      h('div', { class: 'composer' },
        h('div', { class: 'field' }, h('p', { class: 'field-l', text: 'Project' }),
          h('div', { class: 'choices' }, ...ps.map((x) => h('button', { class: 'choice', type: 'button', 'aria-pressed': String(x.project.id === startForm.project), onclick: () => set('project', x.project.id), key: x.project.id },
            avatar(x.project.name), h('span', { class: 'choice-main' }, h('b', { text: x.project.name }), h('span', { class: x.project.agent ? '' : 'warn-t', text: x.project.agent ? x.project.agent.name + ' · ' + x.project.agent.model : 'No agent: run aas setup' })), x.project.id === startForm.project ? ic('check', 'sm choice-check') : null)))),
        h('div', { class: 'field' },
          h('div', { class: 'seg', role: 'group', 'aria-label': 'What to start' },
            h('button', { type: 'button', 'aria-pressed': String(startForm.mode === 'goal'), onclick: () => set('mode', 'goal') }, ic('sparkle', 'sm'), 'Describe a goal'),
            h('button', { type: 'button', 'aria-pressed': String(startForm.mode === 'group'), disabled: written.length === 0, 'data-tip': written.length === 0 ? 'No groups are written in this project’s aas.yaml' : null, onclick: () => set('mode', 'group') }, ic('list', 'sm'), 'Run a written group', written.length ? h('span', { class: 'seg-n', text: String(written.length) }) : null)),
          startForm.mode === 'goal'
            ? h('div', { class: 'goalbox' },
              h('textarea', { class: 'goal-in', 'aria-label': 'The goal, as a sentence', placeholder: 'Add tests for the date parser, covering leap years and time zones', rows: '3', value: startForm.goal, oninput: (e) => { startForm.goal = e.target.value; render(); }, onkeydown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); startWork(p); } } }),
              h('div', { class: 'goal-foot' }, h('span', { class: 'dim small', text: 'One sentence, as you would brief a colleague.' }), h('span', { class: 'dim small' }, kbd('⌘', '↵'), ' to review')))
            : h('div', { class: 'choices col' }, ...written.map((g) => h('button', { class: 'choice', type: 'button', 'aria-pressed': String(g.id === startForm.group), onclick: () => set('group', g.id), key: g.id },
              h('span', { class: 'kind' }, ic('list', 'sm')), h('span', { class: 'choice-main' }, h('b', { class: 'mono', text: g.id }), h('span', { text: g.purpose + ' · ' + plural(g.hours, 'hour') + ' · ' + g.budget })), g.id === startForm.group ? ic('check', 'sm choice-check') : null)))),
        startForm.mode === 'goal' ? h('div', { class: 'limits' },
          h('div', { class: 'field' }, h('p', { class: 'field-l' }, ic('clock', 'sm'), 'Time it may take'),
            h('div', { class: 'presets' }, ...HOURS.map((x) => h('button', { type: 'button', class: 'preset', 'aria-pressed': String(startForm.hours === x), onclick: () => set('hours', x) }, x + ' h')),
              h('span', { class: 'stepper' }, h('button', { type: 'button', 'aria-label': 'One hour less', onclick: () => set('hours', Math.max(1, startForm.hours - 1)) }, ic('minus', 'sm')), h('output', { class: 'tnum', 'aria-live': 'polite', text: startForm.hours + ' h' }), h('button', { type: 'button', 'aria-label': 'One hour more', onclick: () => set('hours', Math.min(720, startForm.hours + 1)) }, ic('plus', 'sm'))))),
          h('div', { class: 'field' }, h('p', { class: 'field-l' }, ic('coins', 'sm'), 'Most it may spend'),
            h('div', { class: 'presets' }, ...BUDGETS.map((x) => h('button', { type: 'button', class: 'preset', 'aria-pressed': String(startForm.budget === x), onclick: () => set('budget', x) }, num(x).toFixed(0) + ' USD')),
              h('label', { class: 'money' }, h('input', { type: 'text', inputmode: 'decimal', value: startForm.budget, 'aria-label': 'Budget in USD', oninput: (e) => { startForm.budget = e.target.value; render(); } }), h('span', { text: 'USD' }))))) : null),
      h('aside', { class: 'flow' },
        h('p', { class: 'flow-h', text: 'What happens next' }),
        h('ol', { class: 'flow-steps' }, ...steps.map((st, i) => h('li', { class: 'flow-step' + (st[0] === 'fp' ? ' you' : '') }, h('span', { class: 'flow-n' }, ic(st[0], 'sm')), h('span', { class: 'flow-main' }, h('b', { text: st[1] }), h('span', { text: st[2] })), h('span', { class: 'flow-i tnum', text: String(i + 1) })))),
        h('button', { class: 'btn primary lg block' + (busy.has('start') ? ' is-busy' : ''), type: 'button', disabled: Boolean(why) || busy.size > 0, onclick: () => startWork(p) }, busy.has('start') ? 'Asking the Sentinel…' : 'Review and approve', kbd('⌘', '↵')),
        h('p', { class: 'flow-why ' + (why ? 'warn-t' : 'dim'), text: why || 'Nothing runs until you approve it on Waiting.' }))));
}
async function startWork(p) {
  if (busy.size > 0) return;
  const goal = startForm.goal.trim().replace(/\s+/g, ' ');
  if (startForm.mode === 'goal' && !/\s/.test(goal)) { toast('Write the goal as a sentence.', 'bad'); return; }
  busy.add('start');
  render();
  try {
    const body = startForm.mode === 'goal' ? { project: p.project.id, group: goal, hours: startForm.hours, budget: startForm.budget.trim() + ' USD' } : { project: p.project.id, group: startForm.group };
    const r = await post('/start', body);
    if (!r.ok) { toast(r.error.message, 'bad'); return; }
    startForm.goal = '';
    const ids = r.data.requests || [r.data.request];
    toast('Read what will run, then approve it with Touch ID.', 'ok');
    await load();
    const q = D.projects.find((x) => x.project.id === p.project.id);
    const first = q && q.pending.find((x) => ids.includes(x.id));
    location.hash = first ? reqHref(q, first) : '#waiting';
  } finally {
    busy.delete('start');
    render();
  }
}
`;
