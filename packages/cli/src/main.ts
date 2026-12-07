import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import type { Json } from '@aas/core';
import type { Signature } from '@aas/core';
import { AasFailure, exitCodeFor, failureEnvelope, successEnvelope, toFailure, verify, cleanTerminal } from '@aas/core';
import { ask, defaultStateDir, projectState, stopEverywhere } from './control.js';
import { VERSION } from './version.js';

/**
 * The `aas` command line. Commands that act talk to the Sentinel over its control socket; all of them
 * follow the same rules: `--json` gives exactly one JSON document on stdout, human text
 * goes to stdout, diagnostics to stderr, and every failure has a reason code and a fixed exit code
 * (docs/specs/errors.md).
 */

export type Output = { write(chunk: string): unknown };
export type Io = { stdout: Output; stderr: Output };

const HELP = `Usage: aas <command> [options] [--json]

Commands:
  setup                   Set this machine up, once: finds Claude Code and Codex and asks for each one's key (nothing
                          is shown as you type it)
  init                    Make this folder a project (needs --name and --commit-library yes|no); run in a moved
                          project folder, it serves it from there; --afresh starts a project afresh
  remove                  Stop serving this project for good (needs --yes); its folder is left as it is
  rotate-keys             Replace every one of the Sentinel's keys (needs --yes); what the old ones signed still
                          verifies
  open                    Print a one-time link to the console, after checking the Sentinel answers on it
  grant                   Ask to grant the project the permissions in aas.yaml
  price <model>           Ask to approve a model's price per million tokens: --input and --output, like
                          "3.00 USD"; spend on the model is counted at it, and a model without one is not used
  install <source>        Install a library: a file, an https:// URL, or git+https://host/repo.git#ref:path
  groups                  List the project's groups
  start <group|"goal">    Start a group written in aas.yaml, or have the agent plan the work for a goal (a sentence
                          in quotes; --hours and --budget, 2 and "5.00 USD" by default). It starts at once, within
                          the project's grant; a first start also asks for the grant and the model's price, which you
                          approve with your passkey
  agent <name>            Set up an agent on this machine: --binary <path> --url <provider>, its key on stdin
  renew <group>           Renew a standing group now; with --tools, which adds tools to it, you approve with your
                          passkey
  end <group>             End a group now; its running work winds down
  doctor                  Check the project, the Sentinel, Laya and the sandbox helper
  release-text <version>  Print the text to sign to endorse the living library as <version>
  publish <version>       Publish the endorsed release (needs --key and --signature)
  library                 Show the project's living library file
  unpack <file>           Lay a library out as files to read and compare (needs --out <new folder>)
  pack <folder>           Rebuild a library unpacked there, byte for byte (needs --out <new file>); one changed
                          since it was signed is refused
  resume                  Let work start again after stop
  status                  Show the Sentinel and its running attempts
  feed                    List requests waiting for your decision
  approve [request...]    Print a one-time link to decide what is waiting with your passkey: everything in this
                          project, or the requests named (the start of an id is enough), all with one Touch ID
  answer <id> yes|no      Answer a routine request without a passkey (an observe project's plan, a goal's
                          judgement); the start of an id is enough
  judge [<id> met|unmet]  List the goals waiting for your judgement, with Laya's second opinion; or judge one, with
                          no passkey
  register                Print a one-time link to register your first passkey, or one more you were approved to add
  audit <verify|export>   Check the audit log's whole chain and every signed checkpoint (--anchors <file> adds
                          ones you kept), or write the checkpoints to keep (--out <file>)
  sign-out                End every session open on the web interface
  passkeys                List the project's passkeys
  add-passkey             Ask to add another passkey (you approve with one you have), then: aas register
  revoke-passkey <id>     Ask to revoke a passkey (you approve with another); the last cannot be revoked
  revoke <contract>       Revoke a contract and everything under it (needs --reason)
  stop                    Stop every running attempt now
  version                 Print the AAS version
  help                    Show this help

Options:
  --name <name>           The project's name, for init (plain lowercase)
  --commit-library <yes|no>  Whether to commit the living library file to git, for init
  --autonomy <preset>     observe, supervised (default) or autonomous, for init
  --licence <spdx>        The library's licence, for init (default UNLICENSED)
  --dir <dir>             The project folder (default: the current folder)
  --afresh                For init: give the project a new identity and start its record anew (in Basic mode,
                          after you move or delete its .aas); the old project is never served again
  --yes                   For remove and rotate-keys: yes, do it
  --key <file>            Your enrolled signing key's public half, for publish
  --signature <file>      The signature of the release text (ssh-keygen -Y sign -n aas-library), for publish
  --reason <text>         Why a contract is revoked
  --hours <n>             For start with a goal: the deadline, in hours
  --budget <"5.00 USD">   For start with a goal: what it may spend
  --input <"3.00 USD">    For price: the price per million input tokens
  --output <"15.00 USD">  For price: the price per million output tokens
  --cache-write <amount>  For price: per million tokens written to the prompt cache (default: twice the input price)
  --cache-read <amount>   For price: per million tokens read from the prompt cache (default: the input price)
  --binary <path>         For agent: the agent's executable
  --url <https url>       For agent: the model provider its requests go to
  --model <model>         For agent: the model new projects use with it by default
  --tools <a@1,b@2>       For renew: tools the group may use from its renewal (an installed library's: lib:<library>:<name>@1)
  --state-dir <dir>       The Sentinel's state directory (default: $AAS_STATE_DIR, or the platform's)
  --no-open               Print a link to approve or register without opening it in the browser
  --json                  Print exactly one JSON document on stdout
  --version               Same as "aas version"
  --help                  Same as "aas help"
`;

type Parsed = { readonly words: string[]; readonly json: boolean; readonly options: Record<string, string> };

const FLAG_OPTIONS = new Set(['--yes', '--afresh', '--no-open']);
const VALUE_OPTIONS = new Set(['--reason', '--state-dir', '--name', '--commit-library', '--autonomy', '--licence', '--dir', '--key', '--signature', '--tools', '--out', '--anchors', '--binary', '--url', '--hours', '--budget', '--input', '--output', '--cache-write', '--cache-read', '--model']);

function parse(argv: readonly string[]): Parsed {
  let json = false;
  const words: string[] = [];
  const options: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--json') json = true;
    else if (arg === '--version') words.push('version');
    else if (arg === '--help' || arg === '-h') words.push('help');
    else if (FLAG_OPTIONS.has(arg)) options[arg.slice(2)] = 'yes';
    else if (VALUE_OPTIONS.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new AasFailure('usage.invalid_argument', `${arg} needs a value.`, { option: arg });
      options[arg.slice(2)] = value;
      i += 1;
    } else if (arg.startsWith('-')) throw new AasFailure('usage.invalid_argument', `Unknown option: ${arg}`, { option: arg });
    else words.push(arg);
  }
  return { words, json, options };
}

/** `aas audit verify` and `aas audit export` (docs/specs/audit-log.md; ASVS V16.4.3). */
async function audit(stateDir: string, action: string, options: Record<string, string>): Promise<Json> {
  const { existsSync, readFileSync, writeFileSync } = await import('node:fs');
  if (action === 'export') {
    if (options.out === undefined) throw new AasFailure('usage.invalid_argument', 'Say where to write the checkpoints: --out <file>.', {});
    const data = await ask(stateDir, 'audit-export') as { checkpoints: Json[] };
    if (existsSync(options.out)) throw new AasFailure('usage.invalid_argument', 'That file exists: name a new one, so nothing is overwritten.', { out: options.out });
    writeFileSync(options.out, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    return { written: options.out, count: data.checkpoints.length };
  }
  if (action !== 'verify') throw new AasFailure('usage.invalid_argument', 'aas audit verify, or aas audit export --out <file>.', { action });
  const kept = options.anchors === undefined ? [] : (JSON.parse(readFileSync(options.anchors, 'utf8')) as { checkpoints?: Json[] }).checkpoints ?? [];
  return ask(stateDir, 'audit-verify', { anchors: kept });
}

const ARITY: Record<string, number> = { setup: 0, open: 0, init: 0, remove: 0, 'rotate-keys': 0, start: 1, agent: 1, judge: 0, answer: 2, pack: 1, unpack: 1, grant: 0, price: 1, install: 1, library: 0, resume: 0, groups: 0, renew: 1, end: 1, doctor: 0, 'release-text': 1, publish: 1, status: 0, feed: 0, approve: 1, register: 0, passkeys: 0, 'sign-out': 0, audit: 1, 'add-passkey': 0, 'revoke-passkey': 1, revoke: 1, stop: 0, version: 0, help: 0 };

/** What a person reads for each command's answer (exported for tests). */
export function human(command: string, data: Json): string {
  const d = data as Record<string, unknown>;
  switch (command) {
    case 'feed': {
      const ended = (d.ended ?? []) as { group: string; how: string; reason: string; at: string }[];
      const pending = d.pending as { id: string; view: string; requestedAt: string; passkey?: boolean }[];
      // Routine work is answered without a passkey; everything else waits for aas approve.
      const waiting = pending.length === 0 ? 'Nothing is waiting for you.\n' : pending.map((p) => `${p.id}  ${p.requestedAt}\n  ${p.view.split('\n').join('\n  ')}\n${p.passkey === false ? `  No passkey needed: aas answer ${p.id} yes|no\n` : ''}`).join('');
      return waiting + (ended.length === 0 ? '' : `Ended in the last day:\n${ended.map((e) => `  ${e.group}  ${e.how}: ${ENDINGS[e.reason] ?? e.reason}  ${e.at}\n`).join('')}`);
    }
    case 'open':
    case 'approve': {
      const n = Array.isArray(d.requests) ? d.requests.length : 1;
      return `${n > 1 ? `${String(n)} requests to decide together. ` : ''}Open this link in your browser (it works once):\n${String(d.url)}\n`;
    }
    case 'register':
      return `Open this link in your browser (it works once):\n${String(d.url)}\n`;
    case 'passkeys': {
      const list = d.passkeys as { id: string; registeredAt: string; revokedAt: string | null }[];
      return list.length === 0 ? 'No passkey is registered yet: aas register.\n' : list.map((p) => `${p.id}  registered ${p.registeredAt}${p.revokedAt === null ? '' : `, revoked ${p.revokedAt}`}\n`).join('');
    }
    case 'sign-out':
      return `Ended ${String(d.ended)} web session(s).\n`;
    case 'audit':
      return d.written === undefined
        ? `The audit log holds: ${String(d.entries)} entries, ${String(d.checkpoints)} signed checkpoints; the chain is whole.\n`
        : `Wrote ${String(d.count)} signed checkpoint(s) to ${d.written as string}. Keep it somewhere this machine cannot change.\n`;
    case 'add-passkey':
    case 'revoke-passkey':
      return `Asked. Approve it with: aas approve ${String(d.request)}\n`;
    case 'revoke':
      return `Revoked: ${(d.revoked as string[]).join(', ') || 'nothing new'}. Stopped ${String(d.stopped)} running attempt(s).\n`;
    case 'stop':
      return `Stopped ${String(d.stopped)} running attempt(s) on ${String(d.nodes)} node(s).\n`;
    case 'grant':
      return `Asked. Approve it with: aas approve ${String(d.request)}\n`;
    case 'price':
      return `Asked to approve the price of ${String(d.model)}: aas approve ${String(d.request)}\n`;
    case 'install': {
      const plan = d.plan as { item: string; outcome: string; reason?: string }[];
      return `${plan.map((x) => `${x.item}: ${x.outcome}${x.reason === undefined ? '' : ` (${x.reason})`}`).join('\n')}\nNothing is installed until you approve it: aas approve ${String(d.request)}\n`;
    }
    case 'library':
      return Number(d.revision) === 0 ? 'The living library file has not been written yet.\n' : `${String(d.path)} (revision ${String(d.revision)})\n`;
    case 'resume':
      return 'Work may start again.\n';
    case 'groups': {
      const groups = d.groups as { id: string; state: string; completion: string }[];
      return groups.length === 0 ? 'No groups.\n' : groups.map((g) => `${g.id}  ${g.completion}  ${g.state}\n`).join('');
    }
    case 'renew':
    case 'end':
      if (d.decided !== true) return `Asked, since it adds tools. Approve it with your passkey: aas approve ${String(d.request)}\n`;
      return command === 'end' ? `Ending ${String(d.group)}: its running work winds down.\n` : `Renewing ${String(d.group)} now.\n`;
    case 'answer':
      return `${d.decided === 'approve' ? 'Approved' : 'Denied'} ${String(d.request)}, with no passkey.\n`;
    case 'doctor':
      return `${Object.entries(d).map(([k, v]) => `${k}: ${v === null ? 'none' : String(v as string | boolean)}`).join('\n')}\n`;
    case 'release-text':
      return String(d.text);
    case 'publish':
      return `Published ${String(d.path)}. Personal details found in it, to review: ${String((d.personal as unknown[]).length)}.\n`;
    case 'unpack':
      return `Unpacked into ${String(d.folder)}: library.yaml and ${String(d.files)} tool file(s) under files/.\n`;
    case 'pack':
      return `Packed into ${String(d.file)}, exactly as it was signed.\n`;
    case 'judge': {
      if (d.waiting === undefined) return `Judged ${String(d.request)}: ${d.decided === 'approve' ? 'met' : 'not met'}.\n`;
      const waiting = d.waiting as { request: string; group: string; goal: string; laya: { opinion: string; percent?: number } | null }[];
      if (waiting.length === 0) return 'No goals are waiting for your judgement.\n';
      return waiting.map((w) => `${w.request}  ${w.group}: ${w.goal}  Laya: ${w.laya === null ? 'no opinion' : w.laya.opinion === 'unsure' ? 'unsure' : `met (${String(w.laya.percent ?? 0)}%)`}\n`).join('') + 'Judge each with aas judge <request> met|unmet (no passkey needed).\n';
    }
    case 'agent':
      return `The agent ${String(d.agent)} is set up on this machine. Its install folder, ${String(d.installRoot)}, is readable to it in its sandbox.\n`;
    case 'start': {
      if (d.started === true) return `Starting ${String(d.group)}, within the project's grant. aas groups shows how it goes.\n`;
      const n = Array.isArray(d.requests) ? d.requests.length : 1;
      const what = n > 1 ? `to start ${String(d.group)}, with ${n === 2 ? 'what it needs first' : 'the grant and prices it needs first'}` : `to start ${String(d.group)}`;
      return `Asked ${what}. Approve ${n > 1 ? 'them together ' : ''}with your passkey (the link works once):\n${String(d.url)}\n`;
    }
    case 'rotate-keys':
      return `${(d.rotated as { key: string; retired: string; current: string }[]).map((r) => `${r.key}: ${r.retired.slice(0, 16)} retired, ${r.current.slice(0, 16)} now`).join('\n')}\nThe Sentinel signs with the new keys; what the old ones signed still verifies.\n`;
    case 'remove':
      return `The Sentinel no longer serves the project in ${String(d.root)}, and never will again under its identity. Its folder is as it was.\n`;
    case 'afresh': {
      const served = d.served as { running: boolean; problem: string | null };
      return `This folder is now a new project; the old one is never served again.\n${served.running ? 'The Sentinel serves this project.' : `The Sentinel could not start this project: ${String(served.problem)}`}\n`;
    }
    case 'init': {
      const lib = d.library as { commitToGit: boolean } | undefined;
      const made = lib === undefined ? '' : `This folder is now the project ${String(d.name)} (${String(d.autonomy)}). Its living library file will ${lib.commitToGit ? 'be committed to git' : 'be kept out of git'}.\n`;
      const served = d.served as { running: boolean; problem: string | null } | null;
      if (served === null) return `${made}The Sentinel is not running: start aas-sentinel, then run aas init here again so it serves this project.\n`;
      const agent = d.agent as { name: string; model: string } | undefined;
      const uses = made !== '' && agent !== undefined ? `Its agent is ${agent.name}, using ${agent.model}.\n` : '';
      const register = typeof d.register === 'string' ? `Register your passkey, once for this machine (the link works once):\n${d.register}\n` : '';
      const next = made !== '' && served.running ? (agent === undefined ? 'Next: run aas setup to set up your agent.\n' : 'Next: describe a group of work in aas.yaml, or give a goal: aas start "…".\n') : '';
      return `${made}${uses}${served.running ? 'The Sentinel serves this project.' : `The Sentinel could not start this project: ${String(served.problem)}`}\n${register}${next}`;
    }
    default: {
      const attempts = d.attempts as string[];
      return `The Sentinel is running (pid ${String(d.pid)}). ${attempts.length === 0 ? 'No attempts are running.' : `Running: ${attempts.join(', ')}.`}\n`;
    }
  }
}

/**
 * The console link, given only once the listener on its port proves it is this Sentinel: it signs a
 * random challenge with the key the control socket names (a port another process took gets no link).
 */
export async function openConsole(stateDir: string, fetchJson: (url: string) => Promise<unknown> = async (url) => (await fetch(url)).json(), socket?: string): Promise<Json> {
  const link = (await ask(stateDir, 'console-link', {}, 30_000, socket)) as { url: string; origin: string; publicKey: string };
  const { randomBytes } = await import('node:crypto');
  const challenge = randomBytes(32).toString('base64url');
  const answer = (await fetchJson(`${link.origin}/listener?c=${challenge}`)) as { data?: { signature?: Signature } };
  const signature = answer.data?.signature;
  if (signature === undefined || !verify('ui.listener', { challenge, origin: link.origin }, signature, Buffer.from(link.publicKey, 'base64'))) throw new AasFailure('integrity.signature_invalid', 'Something other than the Sentinel is answering on the console\'s port; no link was given.', {});
  return { url: link.url };
}

/** Reads a library to install, from a file, an https:// URL or git+https://host/repo.git#ref:path, as text. */
export async function librarySource(source: string, given?: Pick<typeof import('@aas/library'), 'fetchUrl' | 'fetchGit'>): Promise<Record<string, Json>> {
  const lib = given ?? await import('@aas/library');
  if (source.startsWith('https://') && !new URL(source).pathname.endsWith('.library.yaml')) throw new AasFailure('usage.invalid_argument', 'A library is a .library.yaml file.', { source });
  if (source.startsWith('https://')) return { text: await lib.fetchUrl(source), source: { kind: 'url', url: source } };
  const git = /^git\+(https:\/\/[^#]+)#([^:]+):(.+)$/.exec(source);
  if (git !== null) {
    const [, url = '', ref = '', path = ''] = git;
    const { text, commit } = await lib.fetchGit(url, ref, path);
    return { text, source: { kind: 'git', url, commit, path } };
  }
  if (source.startsWith('git+')) throw new AasFailure('usage.invalid_argument', 'A git source is git+https://host/repo.git#ref:path.', {});
  // A library is a .library.yaml file however it comes (ASVS V5.2.2).
  if (!source.endsWith('.library.yaml')) throw new AasFailure('usage.invalid_argument', 'A library is a .library.yaml file.', { source });
  const { readFileSync } = await import('node:fs');
  return { text: readFileSync(source, 'utf8'), source: { kind: 'file', path: source } };
}

/** Opens a one-time local link in the person's browser, without waiting; if it cannot, the printed link stands. */
export function openInBrowser(url: string, platform: NodeJS.Platform, spawnFn: typeof import('node:child_process').spawn = spawn): void {
  try {
    const child = spawnFn(platform === 'darwin' ? '/usr/bin/open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // The link is printed above.
  }
}

/** Why a group ended, in words (docs/public/specs/errors.md lists the reasons). */
const ENDINGS: Readonly<Record<string, string>> = {
  goals_met: 'its goals were met', goals_unmet: 'its goals were not met', deadline: 'its deadline passed', futility: 'its plan could not be finished',
  not_renewed: 'its lease was not renewed', purpose_moot: 'its purpose no longer applies', parent_ended: 'the group above it ended', project_cleared: 'the project was cleared',
  budget: 'its budget was spent', stopped_by_human: 'you stopped it', rogue: 'it acted outside its contract', authority_violation: 'it broke its authority',
};

/** How a link is opened: replaced in tests, so none opens a real browser. */
export const browser: { open: (url: string, platform: NodeJS.Platform) => void } = { open: openInBrowser };

/** Everything on standard input, for a secret that must never be an argument (a provider's key). */
export async function readStdin(input: AsyncIterable<Buffer | string> = process.stdin): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of input) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  return Buffer.concat(chunks).toString('utf8');
}

export async function run(argv: readonly string[], io: Io, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, input: () => Promise<string> = readStdin, secret?: (question: string) => Promise<string>): Promise<number> {
  const json = argv.includes('--json');
  try {
    // AAS has no sandbox for Windows in v1: everything but version and help says so.
    if (platform === 'win32' && !argv.some((a) => ['version', '--version', 'help', '--help', '-h'].includes(a))) throw new AasFailure('unavailable.sandbox', 'AAS is not supported on this platform: it has no sandbox for Windows yet.', { platform });
    const { words, options } = parse(argv);
    const [command = 'help', ...rest] = words;
    const arity = ARITY[command];
    if (arity === undefined) throw new AasFailure('usage.unknown_command', `Unknown command: ${command}`, { command });
    // aas approve takes any number of requests, or none for everything waiting; aas judge lists, or judges one.
    if (command === 'judge' && rest.length !== 0 && rest.length !== 2) throw new AasFailure('usage.invalid_argument', 'aas judge lists the goals waiting; aas judge <request> met|unmet judges one.', { arguments: words });
    if (command !== 'approve' && command !== 'judge' && rest.length !== arity) throw new AasFailure('usage.invalid_argument', arity === 0 ? 'Give one command at a time.' : `${command} takes exactly ${String(arity)} argument${arity === 1 ? '' : 's'}.`, { arguments: words });
    if (command === 'version') {
      io.stdout.write(json ? `${JSON.stringify(successEnvelope({ name: 'aas', version: VERSION }))}\n` : `aas ${VERSION}\n`);
      return 0;
    }
    if (command === 'help') {
      io.stdout.write(json ? `${JSON.stringify(successEnvelope({ help: HELP }))}\n` : HELP);
      return 0;
    }
    if (command === 'init' && options.afresh === 'yes') {
      const folder = resolve(options.dir ?? process.cwd());
      const host = join(options['state-dir'] ?? defaultStateDir(env), 'host.sock');
      if (!existsSync(host)) throw new AasFailure('unavailable.sentinel', 'The Sentinel is not running: start aas-sentinel first, so the old project can give way.', {});
      const { renewProjectId } = await import('@aas/library');
      const { writeFileSync } = await import('node:fs');
      const renewed = renewProjectId(folder);
      let served: Json;
      try {
        served = await ask('', 'add', { root: folder, replaces: renewed.old }, 30_000, host);
      } catch (e) {
        // Refused: the folder keeps the project it had.
        writeFileSync(join(folder, 'aas.yaml'), renewed.before, { mode: 0o644 });
        throw e;
      }
      const data = { afresh: true, replaced: renewed.old, id: renewed.id, served } as unknown as Json;
      io.stdout.write(json ? `${JSON.stringify(successEnvelope(data))}\n` : cleanTerminal(human('afresh', data)));
      return 0;
    }
    if (command === 'unpack' || command === 'pack') {
      if (options.out === undefined) throw new AasFailure('usage.invalid_argument', `Say where to write it: --out <${command === 'unpack' ? 'new folder' : 'new file'}>.`, {});
      const { existsSync: exists, mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
      const lib = await import('@aas/library');
      const out = resolve(options.out);
      // Nothing is ever overwritten: the folder or file must be new.
      if (exists(out)) throw new AasFailure('usage.invalid_argument', 'That exists: name a new one, so nothing is overwritten.', { out });
      let data: Json;
      if (command === 'unpack') {
        const { libraryYaml, files } = lib.unpackLibrary(readFileSync(rest[0] ?? '', 'utf8'));
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, 'library.yaml'), libraryYaml, { flag: 'wx' });
        for (const [place, content] of Object.entries(files)) {
          mkdirSync(dirname(join(out, place)), { recursive: true });
          writeFileSync(join(out, place), content, { flag: 'wx' });
        }
        data = { folder: out, files: Object.keys(files).length };
      } else {
        const folder = resolve(rest[0] ?? '');
        const text = lib.packLibrary(readFileSync(join(folder, 'library.yaml'), 'utf8'), (place) => (exists(join(folder, place)) ? readFileSync(join(folder, place), 'utf8') : null));
        writeFileSync(out, text, { flag: 'wx' });
        data = { file: out };
      }
      io.stdout.write(json ? `${JSON.stringify(successEnvelope(data))}\n` : cleanTerminal(human(command, data)));
      return 0;
    }
    if (command === 'agent') {
      if (options.binary === undefined || options.url === undefined) throw new AasFailure('usage.invalid_argument', 'Give the agent\'s executable and its provider: --binary <path> --url <https url>, with the key on standard input.', {});
      const key = (await input()).trim();
      const host = join(options['state-dir'] ?? defaultStateDir(env), 'host.sock');
      const data = await ask('', 'agent', { name: rest[0] ?? '', binary: resolve(options.binary), url: options.url, key, ...(options.model === undefined ? {} : { model: options.model }) }, 10_000, host);
      io.stdout.write(json ? `${JSON.stringify(successEnvelope(data))}\n` : cleanTerminal(human('agent', data)));
      return 0;
    }
    // The console for the whole machine, from any folder (docs/console-plan.md).
    if (command === 'open') {
      const host = join(options['state-dir'] ?? defaultStateDir(env), 'host.sock');
      if (existsSync(host)) {
        const data = await openConsole('', undefined, host);
        io.stdout.write(json ? `${JSON.stringify(successEnvelope(data))}\n` : cleanTerminal(human(command, data)));
        const url = (data as { url: string }).url;
        if (!json && options['no-open'] !== 'yes' && (io.stdout as { isTTY?: boolean }).isTTY === true && env.AAS_NO_BROWSER === undefined) browser.open(url, platform);
        return 0;
      }
    }
    if (command === 'setup') {
      const { hiddenLine, setup } = await import('./setup.js');
      const host = join(options['state-dir'] ?? defaultStateDir(env), 'host.sock');
      if (!existsSync(host)) throw new AasFailure('unavailable.sentinel', 'The Sentinel is not running: install AAS with --service, or start aas-sentinel, first.', {});
      const done = await setup({ write: (t) => io.stdout.write(cleanTerminal(t)), secret: secret ?? ((q) => hiddenLine(q)), host: (op, args = {}) => ask('', op, args, 10_000, host) });
      if (json) io.stdout.write(`${JSON.stringify(successEnvelope(done))}\n`);
      return 0;
    }
    if (command === 'rotate-keys') {
      if (options.yes !== 'yes') throw new AasFailure('usage.invalid_argument', 'Rotating replaces every one of the Sentinel\'s keys: say so with --yes.', {});
      const host = join(options['state-dir'] ?? defaultStateDir(env), 'host.sock');
      const data = await ask('', 'rotate-keys', {}, 30_000, host);
      io.stdout.write(json ? `${JSON.stringify(successEnvelope(data))}\n` : cleanTerminal(human('rotate-keys', data)));
      return 0;
    }
    if (command === 'remove') {
      if (options.yes !== 'yes') throw new AasFailure('usage.invalid_argument', 'Removing a project stops serving it for good: say so with --yes.', {});
      const host = join(options['state-dir'] ?? defaultStateDir(env), 'host.sock');
      const data = await ask('', 'remove', { dir: resolve(options.dir ?? process.cwd()) }, 30_000, host);
      io.stdout.write(json ? `${JSON.stringify(successEnvelope(data))}\n` : cleanTerminal(human('remove', data)));
      return 0;
    }
    if (command === 'init') {
      // The project is named after its folder and keeps its living library out of git, unless told otherwise.
      const commit = options['commit-library'] ?? 'no';
      if (commit !== 'yes' && commit !== 'no') throw new AasFailure('usage.invalid_argument', 'Say whether to commit the living library file to git: --commit-library yes or no.', {});
      const autonomy = options.autonomy ?? 'supervised';
      if (autonomy !== 'observe' && autonomy !== 'supervised' && autonomy !== 'autonomous') throw new AasFailure('usage.invalid_argument', '--autonomy is observe, supervised or autonomous.', {});
      // Loaded only here: the library package opens the store, and the other commands need neither.
      const { initProject } = await import('@aas/library');
      const folder = resolve(options.dir ?? process.cwd());
      const host = join(options['state-dir'] ?? defaultStateDir(env), 'host.sock');
      // Run again in a project folder, init only asks the machine's Sentinel to serve it.
      const again = existsSync(join(folder, 'aas.yaml')) && existsSync(host);
      const name = options.name ?? basename(folder).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
      if (name === '') throw new AasFailure('usage.invalid_argument', 'Name the project with --name.', {});
      const made = again ? undefined : initProject(folder, { name, commitLibrary: commit === 'yes', autonomy, ...(options.licence === undefined ? {} : { licence: options.licence }) });
      // The agent aas setup set up, with its default model, unless aas.yaml names one (decision log §84).
      const state = existsSync(host) ? await ask('', 'setup', {}, 10_000, host).catch(() => null) as { agents: { name: string; model: string | null }[]; passkeys: number } | null : null;
      // An agent set up before models were recorded uses the one aas setup would have given it.
      const { KNOWN_AGENTS } = await import('./setup.js');
      const first = state?.agents.map((a) => ({ name: a.name, model: a.model ?? KNOWN_AGENTS.find((k) => k.name === a.name)?.model() ?? null })).find((a) => a.model !== null);
      let p = made;
      if (made !== undefined && made.agent === undefined && first !== undefined) {
        const { readFileSync, writeFileSync } = await import('node:fs');
        const { readProject, writeProject } = await import('@aas/library');
        const withAgent = { ...readProject(readFileSync(join(folder, 'aas.yaml'), 'utf8')), agent: { name: first.name as 'codex', model: first.model as string } };
        writeFileSync(join(folder, 'aas.yaml'), writeProject(withAgent));
        p = withAgent;
      }
      const served = existsSync(host) ? await ask('', 'add', { root: folder }, 30_000, host) : null;
      // No passkey on this machine yet: the link to register it, once for every project.
      let register: string | null = null;
      if (state?.passkeys === 0 && served !== null && (served as { running?: boolean }).running === true) {
        try {
          register = ((await ask(await projectState(options['state-dir'] ?? defaultStateDir(env), folder), 'register-link')) as { url: string }).url;
        } catch {
          // Already registered by the time it was asked, or not ready: aas register gives it.
        }
      }
      const data = { ...(p === undefined ? {} : p), created: p !== undefined, served, register } as unknown as Json;
      io.stdout.write(json ? `${JSON.stringify(successEnvelope(data))}\n` : cleanTerminal(human(command, data)));
      return 0;
    }
    const machineState = options['state-dir'] ?? defaultStateDir(env);
    // Every command but stop acts on the project this folder (or --dir) is in; stop reaches every project.
    const stateDir = command === 'stop' ? machineState : await projectState(machineState, resolve(options.dir ?? process.cwd()));
    let data: Json;
    if (command === 'approve') data = await ask(stateDir, 'approval-link', { requestIds: rest });
    else if (command === 'register') data = await ask(stateDir, 'register-link');
    else if (command === 'add-passkey') data = await ask(stateDir, 'passkey-add');
    else if (command === 'sign-out') data = await ask(stateDir, 'end-sessions');
    else if (command === 'audit') data = await audit(stateDir, rest[0] ?? '', options);
    else if (command === 'revoke-passkey') data = await ask(stateDir, 'passkey-revoke', { credential: rest[0] ?? '' });
    else if (command === 'revoke') {
      const reason = options.reason;
      if (reason === undefined) throw new AasFailure('usage.invalid_argument', 'Say why with --reason.', {});
      data = await ask(stateDir, 'revoke', { contract: rest[0] ?? '', reason });
    } else if (command === 'stop') data = await stopEverywhere(stateDir);
    else if (command === 'open') data = await openConsole(stateDir);
    else if (command === 'start') {
      const hours = options.hours === undefined ? undefined : Number(options.hours);
      const asked = await ask(stateDir, 'start', { group: rest[0] ?? '', ...(hours === undefined ? {} : { hours }), ...(options.budget === undefined ? {} : { budget: options.budget }) }) as { request: string; group: string; requests?: string[]; started?: boolean };
      // Started at once, needing no passkey; or a first start, with one link for the grant and the price it needs too
      // (decision log §84), all approved with one passkey.
      if (asked.started === true) data = asked;
      else {
        const link = await ask(stateDir, 'approval-link', { requestIds: asked.requests ?? [asked.request] }) as { url: string };
        data = { ...asked, url: link.url };
      }
    } else if (command === 'answer' || (command === 'judge' && rest.length === 2)) {
      // A routine answer, with no passkey: yes or no to a request, or a goal's judgement, met or unmet.
      const [id = '', said = ''] = rest;
      const yes = command === 'judge' ? ['met', 'unmet'] : ['yes', 'no'];
      if (!yes.includes(said)) throw new AasFailure('usage.invalid_argument', command === 'judge' ? 'Judge a goal met or unmet.' : 'Answer yes or no.', { answer: said });
      data = await ask(stateDir, 'answer', { request: id, decision: said === yes[0] ? 'approve' : 'deny', ...(command === 'judge' ? { ask: 'judge' } : {}) });
    }
    else if (command === 'price') data = await ask(stateDir, 'price', { model: rest[0] ?? '', ...(options.input === undefined ? {} : { input: options.input }), ...(options.output === undefined ? {} : { output: options.output }), ...(options['cache-write'] === undefined ? {} : { cacheWrite: options['cache-write'] }), ...(options['cache-read'] === undefined ? {} : { cacheRead: options['cache-read'] }) });
    else if (command === 'renew' || command === 'end') data = await ask(stateDir, command, { group: rest[0] ?? '', ...(options.tools === undefined ? {} : { tools: options.tools.split(',') }) });
    else if (command === 'release-text') data = await ask(stateDir, 'release-text', { version: rest[0] ?? '' });
    else if (command === 'publish') {
      if (options.key === undefined || options.signature === undefined) throw new AasFailure('usage.invalid_argument', 'Give your key and the signature: --key <file> --signature <file>.', {});
      const { readFileSync } = await import('node:fs');
      data = await ask(stateDir, 'publish', { version: rest[0] ?? '', key: readFileSync(options.key, 'utf8'), signature: readFileSync(options.signature, 'utf8') });
    } else if (command === 'install') data = await ask(stateDir, 'install', await librarySource(rest[0] ?? ''), 60_000);
    else data = await ask(stateDir, command);
    // What a person reads is cleaned as it is printed: agent-written text can carry no terminal escapes (ASVS V1.1.2).
    io.stdout.write(json ? `${JSON.stringify(successEnvelope(data))}\n` : cleanTerminal(human(command, data)));
    // A link to act on is opened in the browser for a person at a terminal (decision log §84); it is printed either way.
    const url = (data as { url?: unknown } | null)?.url;
    if (!json && typeof url === 'string' && /^http:\/\/localhost:\d+\/(approve|register|console)\?t=[A-Za-z0-9_-]{43}$/.test(url) && options['no-open'] !== 'yes'
      && (io.stdout as { isTTY?: boolean }).isTTY === true && env.AAS_NO_BROWSER === undefined) browser.open(url, platform);
    return 0;
  } catch (thrown) {
    const failure = toFailure(thrown);
    if (json) io.stdout.write(`${JSON.stringify(failureEnvelope(failure))}\n`);
    else io.stderr.write(cleanTerminal(`aas: ${failure.message} (${failure.code})\n`));
    return exitCodeFor(failure.category);
  }
}
