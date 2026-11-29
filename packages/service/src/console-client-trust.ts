/**
 * The console's client, part five: Share library, the Record, and This machine (aas docs/console-plan.md). The
 * record is told in words, each entry still open to its exact JSON; a library's release text is shown as it is signed.
 */
export const TRUST = String.raw`
// Sharing a library (decision log §87, lib1): what the project's library holds and the personal details found in it,
// then the exact release text, which you endorse with your passkey. Others install the file with aas install.
const lib = { project: null, prep: null, version: '', text: null, published: null, loading: false };
async function libLoad(id) {
  lib.project = id; lib.prep = null; lib.text = null; lib.published = null; lib.loading = true;
  render();
  let r;
  try { r = await post('/library', { project: id, op: 'prep' }); } catch (e) { r = { ok: false, error: { message: 'The Sentinel did not answer. Try again in a moment.' } }; }
  lib.loading = false;
  if (lib.project !== id) return;
  if (!r.ok) lib.prep = { error: r.error.message }; else { lib.prep = r.data; lib.version = r.data.next; }
  render();
}
async function libReview() {
  if (busy.size > 0) return;
  busy.add('lib');
  render();
  try {
    const r = await post('/library', { project: lib.project, op: 'challenge', version: lib.version.trim() });
    if (!r.ok) { toast(r.error.message, 'bad'); return; }
    lib.text = r.data;
    lib.text.version = lib.version.trim();
  } finally {
    busy.delete('lib');
    render();
  }
}
async function libEndorse() {
  if (busy.size > 0 || !lib.text) return;
  busy.add('lib');
  render();
  try {
    const c = lib.text;
    const proof = await passkey(c);
    const r = await post('/library', { project: lib.project, op: 'publish', version: c.version, ...proof });
    if (!r.ok) { toast(r.error.message, 'bad'); return; }
    const done = r.data.path;
    await libLoad(lib.project);
    lib.published = done;
    toast('Released ' + c.version + ', endorsed with your passkey.', 'ok');
  } catch (e) {
    toast('Not endorsed: the passkey was not used.', 'bad');
  } finally {
    busy.delete('lib');
    render();
  }
}
const KINDS = { tool: ['bolt', 'Tool'], guardrail: ['shield', 'Guardrail'] };
const stepH = (n, title, state) => h('h2', { class: 'step-h ' + (state || '') }, h('span', { class: 'step-n' }, state === 'done' ? ic('check', 'sm') : String(n)), title);
const skeleton = (n) => h('div', { class: 'card list', 'aria-busy': 'true' }, ...Array.from({ length: n }, () => h('div', { class: 'lrow' }, h('span', { class: 'sk sk-ic' }), h('span', { class: 'lrow-main' }, h('span', { class: 'sk sk-l' }), h('span', { class: 'sk sk-s' })))));
function library() {
  const ps = D.projects;
  const head = pageHead('Share a library', 'Your project’s tools and guardrails, as one file others install with aas install. Read what it holds, then endorse it with your passkey.');
  if (ps.length === 0) return h('div', { class: 'page narrow' }, head, h('div', { class: 'card' }, empty('empty', 'No project yet', 'Run aas init in a project folder, and it appears here.')));
  if (!ps.some((p) => p.project.id === lib.project)) { if (!lib.loading) { lib.loading = true; setTimeout(() => libLoad((ps.find((p) => p.project.name === filter) || ps[0]).project.id), 0); } return h('div', { class: 'page narrow' }, head, skeleton(3)); }
  const p = lib.prep;
  const pick = h('div', { class: 'lstep' }, stepH(1, 'Project', 'done'), h('div', { class: 'choices' }, ...ps.map((x) => h('button', { class: 'choice', type: 'button', 'aria-pressed': String(x.project.id === lib.project), onclick: () => libLoad(x.project.id), key: x.project.id },
    avatar(x.project.name), h('span', { class: 'choice-main' }, h('b', { text: x.project.name }), h('span', { text: x.project.id === lib.project && p && !p.error ? 'Library ' + p.name + ' · revision ' + p.revision : 'Its library' })), x.project.id === lib.project ? ic('check', 'sm choice-check') : null))));
  if (lib.loading || !p) return h('div', { class: 'page narrow' }, head, pick, skeleton(2));
  if (p.error) return h('div', { class: 'page narrow' }, head, pick, h('div', { class: 'banner bad' }, ic('info'), h('div', {}, h('b', { text: 'This library cannot be shared yet.' }), h('p', { text: p.error }))));
  const holds = h('div', { class: 'lstep' }, stepH(2, 'What it holds', 'done'),
    p.manifests.length === 0 ? h('div', { class: 'card' }, empty('empty', 'Nothing in it yet', 'The tools and guardrails your project uses appear here.'))
      : h('div', { class: 'card list' }, ...p.manifests.map((m) => { const k = KINDS[m.kind] || ['package', m.kind]; return h('div', { class: 'lrow' }, h('span', { class: 'kind' }, ic(k[0], 'sm')), h('span', { class: 'lrow-main' }, h('span', { class: 'lrow-t' }, h('b', { class: 'mono', text: m.name }), h('span', { class: 'tag', text: k[1] }), h('span', { class: 'dim small', text: 'version ' + m.version })), h('span', { class: 'lrow-s', text: m.why }))); })),
    p.personal.length === 0 ? h('p', { class: 'note ok-t' }, ic('shieldCheck', 'sm'), h('span', { text: 'No personal details found in it.' }))
      : h('div', { class: 'banner warn' }, ic('alert'), h('div', {}, h('b', { text: plural(p.personal.length, 'personal detail') + ' found. Everyone you share it with will see ' + (p.personal.length === 1 ? 'it' : 'them') + '.' }),
        h('p', { text: 'If one should not go out, remove it from the project; the library updates itself.' }),
        h('div', { class: 'card list inset' }, ...p.personal.map((f) => h('div', { class: 'lrow' }, h('span', { class: 'lrow-main' }, h('span', { class: 'lrow-t' }, h('b', { text: f.kind }), h('span', { class: 'dim small', text: f.where })), h('span', { class: 'lrow-s mono', text: vis(f.sample) }))))))));
  const release = h('div', { class: 'lstep' }, stepH(3, 'Release', lib.text ? 'done' : ''),
    h('div', { class: 'release-row' },
      h('label', { class: 'money version' }, h('span', { class: 'dim', text: 'Version' }), h('input', { type: 'text', value: lib.version, 'aria-label': 'Release version', spellcheck: 'false', oninput: (e) => { lib.version = e.target.value; lib.text = null; render(); } })),
      !lib.text ? h('button', { class: 'btn primary' + (busy.has('lib') ? ' is-busy' : ''), type: 'button', disabled: busy.size > 0, onclick: libReview }, 'Review the release', ic('arrow', 'sm')) : null),
    lib.text ? h('div', { class: 'signed' },
      h('div', { class: 'signed-head' }, ic('fp', 'sm'), h('span', { text: 'What your passkey signs for ' + p.name + ' ' + lib.text.version }), h('span', { class: 'signed-hash dim', text: 'laid out for reading' })),
      h('pre', { class: 'signed-json', text: vis(JSON.stringify(JSON.parse(lib.text.text), null, 2)) })) : null,
    lib.text ? h('button', { class: 'btn primary lg seal' + (busy.has('lib') ? ' is-busy' : ''), type: 'button', disabled: busy.size > 0, onclick: libEndorse }, ic('fp'), busy.has('lib') ? 'Waiting for Touch ID…' : 'Endorse with your passkey') : null);
  const out = lib.published ? h('div', { class: 'banner ok big' }, ic('seal'), h('div', {}, h('b', { text: 'Released. Share this file; people install it with:' }), h('div', { class: 'cmd' }, h('code', { text: 'aas install ' + lib.published }), copyBtn('aas install ' + lib.published, 'Copy the command')))) : null;
  const past = p.releases.length === 0 ? null : section('Released before', null, h('div', { class: 'card list' }, ...p.releases.map((r) => h('div', { class: 'lrow' }, h('span', { class: 'kind ' + (r.by === 'nobody' ? 'warn' : 'ok') }, ic(r.by === 'nobody' ? 'alert' : 'seal', 'sm')), h('span', { class: 'lrow-main' }, h('span', { class: 'lrow-t' }, h('b', { class: 'mono', text: r.version }), h('span', { class: 'dim small', text: 'revision ' + r.revision + ' · endorsed ' + (r.by === 'passkey' ? 'with a passkey' : r.by === 'ssh' ? 'with an SSH key' : 'by nobody') })), h('span', { class: 'lrow-s mono', text: r.path })), copyBtn('aas install ' + r.path, 'Copy the install command')))));
  return h('div', { class: 'page narrow' }, head, out, pick, holds, release, past);
}

// The record, in words: newest first, by day, each entry open to exactly what was recorded.
const rec = { kind: 'all', q: '', detail: false };
const RKINDS = [['all', 'Everything'], ['decision', 'Decisions'], ['work', 'Work'], ['spend', 'Spend'], ['trust', 'Trust'], ['fault', 'Problems']];
function record() {
  const all = shown().flatMap((p) => p.record.map((e) => ({ p, e, m: humanize(e) }))).sort((a, b) => ts(b.e.at) - ts(a.e.at) || b.e.seq - a.e.seq);
  const base = all.filter((x) => rec.detail || x.m.kind !== 'detail');
  const words = rec.q.toLowerCase().split(/\s+/).filter(Boolean);
  const list = base.filter((x) => (rec.kind === 'all' || x.m.kind === rec.kind) && words.every((w) => (x.m.text + ' ' + x.e.event + ' ' + x.p.project.name + ' ' + (x.m.group || '')).toLowerCase().includes(w))).slice(0, 300);
  const days = [];
  for (const x of list) { const d = dayName(x.e.at); if (!days.length || days[days.length - 1][0] !== d) days.push([d, []]); days[days.length - 1][1].push(x); }
  return h('div', { class: 'page' },
    pageHead('The record', 'Everything the Sentinel decided, did and refused, newest first. Each entry is chained to the one before, so none can be changed or removed unseen.'),
    h('div', { class: 'toolbar' },
      h('div', { class: 'chips', role: 'group', 'aria-label': 'Show' }, ...RKINDS.map(([k, t]) => h('button', { type: 'button', class: 'fchip' + (k === 'fault' ? ' bad' : ''), 'aria-pressed': String(rec.kind === k), onclick: () => { rec.kind = k; render(); } }, t, h('span', { class: 'fchip-n tnum', text: String(k === 'all' ? base.length : base.filter((x) => x.m.kind === k).length) })))),
      h('label', { class: 'searchbox' }, ic('search', 'sm'), h('input', { type: 'search', placeholder: 'Find in the record', 'aria-label': 'Find in the record', value: rec.q, oninput: (e) => { rec.q = e.target.value; render(); } })),
      h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: rec.detail, onchange: (e) => { rec.detail = e.target.checked; render(); } }), h('span', { class: 'switch-ui', 'aria-hidden': 'true' }), h('span', { text: 'Every detail' }))),
    list.length === 0 ? h('div', { class: 'card' }, empty('empty', all.length ? 'Nothing matches' : 'Nothing recorded yet', all.length ? 'Try another word, or show everything.' : 'Decisions and work appear here as they happen.'))
      : h('div', { class: 'chain' }, ...days.map(([d, xs]) => h('section', { class: 'day', key: d }, h('h2', { class: 'day-h' }, h('span', { text: d }), h('span', { class: 'dim tnum', text: plural(xs.length, 'entry', 'entries') })),
        h('ol', { class: 'entries card' }, ...xs.map(({ p, e, m }) => h('li', { class: 'entry', key: p.project.id + ':' + e.seq },
          h('details', {},
            h('summary', { class: 'entry-row' },
              h('time', { class: 'entry-time tnum', datetime: e.at, 'data-tip': full(e.at), text: new Date(ts(e.at)).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) }),
              h('span', { class: 'entry-ic ' + m.tone }, ic(m.icon, 'sm')),
              h('span', { class: 'entry-t', text: m.text }),
              h('span', { class: 'entry-side' }, filter === 'all' ? chip(p.project.name) : null, h('span', { class: 'entry-seq tnum mono', text: '#' + e.seq }), ic('chevDown', 'sm entry-chev'))),
            h('div', { class: 'entry-body' }, h('div', { class: 'entry-meta' }, h('code', { text: e.event }), h('span', { class: 'dim', text: full(e.at) }), copyBtn(JSON.stringify(e.body, null, 2), 'Copy this entry')), h('pre', { class: 'json', text: vis(JSON.stringify(e.body, null, 2)) }))))))))),
    h('div', { class: 'verify card' }, h('span', { class: 'kind ok lg' }, ic('shieldCheck')), h('div', { class: 'verify-main' }, h('b', { text: 'Check the whole chain yourself' }), h('p', { text: 'This page shows the latest entries, without routine ones (restarts, leadership, housekeeping). The command checks every entry and every signed checkpoint.' })), h('div', { class: 'cmd' }, h('code', { text: 'aas audit verify' }), copyBtn('aas audit verify', 'Copy the command'))));
}

// This machine: how the Sentinel runs here, the agents set up, the projects served, and the prices approved.
function machine() {
  const m = D.machine;
  const ps = D.projects;
  const prices = ps.flatMap((p) => p.prices.map((x) => [p, x]));
  return h('div', { class: 'page' },
    pageHead('This machine', null),
    h('div', { class: 'machine-hero card' },
      h('span', { class: 'mh-ic ' + (live === 'live' ? 'ok' : 'warn') }, ic('shieldCheck')),
      h('div', { class: 'mh-main' }, h('h2', { text: live === 'live' ? 'The Sentinel is running' : 'The Sentinel is not answering' }), h('p', { text: m.isolation === 'standard' ? 'Standard mode: it runs in its own system account, apart from yours and the agents’.' : 'Basic mode: it runs in your account. Agents still work only inside each project’s sandbox.' })),
      h('dl', { class: 'facts' },
        h('div', {}, h('dt', { text: 'Mode' }), h('dd', { text: m.isolation === 'standard' ? 'Standard' : 'Basic' })),
        h('div', {}, h('dt', { text: 'Node' }), h('dd', { class: 'mono', text: String(m.node || '—') })),
        h('div', {}, h('dt', { text: 'Laya' }), h('dd', { text: m.engine ? 'On' : 'Off', 'data-tip': m.engine ? String(m.engine) : null })),
        h('div', {}, h('dt', { text: 'Passkeys' }), h('dd', { class: 'tnum', text: String(m.passkeys) })))),
    h('div', { class: 'mgrid' },
      section('Agents', null, m.agents.length === 0 ? h('div', { class: 'card' }, empty('empty', 'No agent set up yet', 'Run aas setup to find Claude Code and Codex.')) : h('div', { class: 'card list' }, ...m.agents.map((a) => h('div', { class: 'lrow' }, avatar(a.name), h('span', { class: 'lrow-main' }, h('b', { text: a.name }), h('span', { class: 'lrow-s', text: a.model ? 'Uses ' + a.model + ' by default' : 'Set up' })), pill('ok', 'Ready'))))),
      section('Laya', null, h('div', { class: 'card pad' }, h('p', { class: 'lead-t', text: m.engine ? 'Laya is on.' : 'Laya is off.' }), h('p', { class: 'dim', text: m.engine ? 'It gives a second opinion on goals and requests; it never approves anything itself.' : 'Goals that pass their check still come to you, with no second opinion.' }), m.engine ? h('p', { class: 'engine-build mono small dim', text: String(m.engine) }) : null))),
    section('Projects', null, h('div', { class: 'card list' }, ...ps.map((p) => h('div', { class: 'lrow proj' }, avatar(p.project.name), h('span', { class: 'lrow-main' }, h('span', { class: 'lrow-t' }, h('b', { text: p.project.name }), h('span', { class: 'tag', text: p.project.autonomy })),
      h('span', { class: 'lrow-s', text: p.project.agent ? p.project.agent.name + ' · ' + p.project.agent.model : 'No agent named' }),
      p.project.grant ? h('span', { class: 'paths' }, h('span', { class: 'paths-l', text: 'Writes' }), ...p.project.grant.write.slice(0, 6).map((w) => h('span', { class: 'path w', text: w })), p.project.grant.read.some((r) => !p.project.grant.write.includes(r)) ? h('span', { class: 'paths-l', text: 'Reads' }) : null, ...p.project.grant.read.filter((r) => !p.project.grant.write.includes(r)).slice(0, 4).map((r) => h('span', { class: 'path', text: r }))) : h('span', { class: 'lrow-s warn-t', text: 'No permissions granted yet: run aas grant.' })),
      h('span', { class: 'lrow-side dim small', text: plural(p.groups.length, 'group') }))))),
    section('Approved prices', null, prices.length === 0 ? h('div', { class: 'card pad dim', text: 'No price approved yet. A model without one is not used.' }) : h('div', { class: 'card tablewrap' }, h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', { text: 'Project' }), h('th', { text: 'Model' }), h('th', { class: 'num', text: 'Input, per million tokens' }), h('th', { class: 'num', text: 'Output, per million tokens' }))),
      h('tbody', {}, ...prices.map(([p, x]) => h('tr', {}, h('td', {}, chip(p.project.name)), h('td', { class: 'mono', text: x.model }), h('td', { class: 'num tnum', text: money(x.input, x.currency) }), h('td', { class: 'num tnum', text: money(x.output, x.currency) }))))))),
    section('Keyboard', null, h('div', { class: 'card pad keys-card' }, h('p', { class: 'dim' }, 'Press ', kbd('?'), ' anywhere for every shortcut, or ', kbd('⌘', 'K'), ' to search and jump.'))));
}
`;
