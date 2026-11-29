import { execFileSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AasFailure, TLS_CLIENT } from '@aas/core';
import { isPrivateAddress } from '@aas/harness';
import { portablePath } from './model.js';
import { MAX_LIBRARY_BYTES } from './yaml.js';

/**
 * Fetching a library to install (decision log §30, §59 ruling 4). From a URL: HTTPS only, to a public name
 * that resolves to a public address (connecting to exactly the address checked), no redirects, within the
 * size limit. From git: the system git over HTTPS only, a shallow clone with no submodules, hooks,
 * credential helpers or other protocols, and the commit recorded. Either way what comes back is only
 * text: installing it is still verified and asked about (`prepareInstall`).
 */

export type FetchOptions = {
  /** For tests only: how a name resolves, which addresses are allowed, extra trust roots, and file:// git. */
  readonly resolve?: (host: string) => Promise<string>;
  readonly allowAddress?: (ip: string) => boolean;
  readonly ca?: string;
  readonly port?: number;
  readonly allowFileGit?: boolean;
  readonly timeoutMs?: number;
  /** For tests only: what `git --version` says. */
  readonly gitVersion?: () => string;
};

const refuse = (why: string): never => {
  throw new AasFailure('denied.flow_not_allowed', `The library cannot be fetched: ${why}.`, {});
};

function checkUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return refuse('it is not a URL');
  }
  if (url.protocol !== 'https:') refuse('it is not HTTPS');
  if (url.username !== '' || url.password !== '') refuse('it carries credentials');
  if (isIP(url.hostname.replace(/^\[|\]$/g, '')) !== 0) refuse('it names an IP address, not a host');
  if (!url.hostname.includes('.') || /\.(local|localhost|internal|lan)$/i.test(url.hostname) || url.hostname === 'localhost') refuse('it is not a public name');
  if (url.port !== '' && url.port !== '443') refuse('it uses a port other than 443');
  // Read exactly as it is written: other parsers (git's, curl's) read a backslash, an at sign or a space differently,
  // and would reach a host this check never saw.
  if (/[\\@\s]/.test(raw) || /%5c/i.test(raw) || (url.href !== raw && url.href !== raw + '/')) refuse('it is not written plainly (no backslash, at sign or space; nothing a parser would rewrite)');
  return url;
}

/** Downloads a library file over HTTPS. */
export async function fetchUrl(raw: string, o: FetchOptions = {}): Promise<string> {
  const url = checkUrl(raw);
  const address = await (o.resolve ?? (async (h: string) => (await lookup(h)).address))(url.hostname);
  if (!(o.allowAddress ?? ((ip: string) => !isPrivateAddress(ip)))(address)) refuse('its host resolves to a private address');
  return new Promise<string>((resolve, reject) => {
    const req = request({ ...TLS_CLIENT, host: address, servername: url.hostname, port: o.port ?? 443, path: `${url.pathname}${url.search}`, method: 'GET', headers: { host: url.hostname, accept: 'application/yaml, text/plain' }, ...(o.ca === undefined ? {} : { ca: o.ca }) }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new AasFailure('denied.flow_not_allowed', `The library cannot be fetched: the server answered ${String(res.statusCode)}.`, {}));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (d: Buffer) => {
        size += d.length;
        if (size > MAX_LIBRARY_BYTES) {
          req.destroy();
          reject(new AasFailure('denied.flow_not_allowed', `The library cannot be fetched: it is over ${String(MAX_LIBRARY_BYTES)} bytes.`, {}));
          return;
        }
        chunks.push(d);
      });
      res.on('end', () => {
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
      res.on('error', reject);
    });
    req.setTimeout(o.timeoutMs ?? 30_000, () => {
      req.destroy(new Error('The server went quiet.'));
    });
    // An overall deadline too, so a slow trickle cannot hold the fetch for ever.
    const deadline = setTimeout(() => {
      req.destroy(new Error('Too slow.'));
    }, (o.timeoutMs ?? 30_000) * 4);
    deadline.unref();
    req.on('close', () => {
      clearTimeout(deadline);
    });
    req.on('error', () => {
      reject(new AasFailure('denied.flow_not_allowed', 'The library cannot be fetched: the server could not be reached.', {}));
    });
    req.end();
  });
}

/**
 * Pins git to the address that was checked (curl's resolve list), so a name that answers differently the second time
 * (DNS rebinding) cannot point the clone at a private host (ASVS V1.3.6).
 */
export function gitPin(url: URL, address: string): string[] {
  const port = url.port === '' ? '443' : url.port;
  return ['-c', `http.curloptResolve=${url.hostname}:${port}:${address.includes(':') ? `[${address}]` : address}`];
}

/** The oldest git that honours `http.curloptResolve` (2.37.0); an older one ignores it, and the address pin with it. */
const MIN_GIT: readonly [number, number] = [2, 37];

/** Whether `git --version`'s answer names a git at least 2.37 ("git version 2.39.5 (Apple Git-154)" does). */
export function gitRecentEnough(answer: string): boolean {
  const m = /^git version (\d+)\.(\d+)/.exec(answer.trim());
  if (m === null) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > MIN_GIT[0] || (major === MIN_GIT[0] && minor >= MIN_GIT[1]);
}

/** Clones a git repository shallowly and reads one library file from it; returns the text and the commit. */
export async function fetchGit(raw: string, ref: string, path: string, o: FetchOptions = {}): Promise<{ text: string; commit: string }> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(ref) || ref.includes('..')) refuse('the branch or tag is not a plain name');
  // A plain path in the repository to a .library.yaml file (itself a protected name inside a project).
  const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';
  portablePath(folder, 'the folder in the repository');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.library\.yaml$/.test(path.slice(path.lastIndexOf('/') + 1))) refuse('the file in the repository is not a .library.yaml file');
  let answer = '';
  try {
    answer = (o.gitVersion ?? (() => execFileSync('git', ['--version'], { encoding: 'utf8', timeout: 10_000 })))();
  } catch {
    // No git at all: refused below like one too old.
  }
  if (!gitRecentEnough(answer)) refuse(`it needs git ${MIN_GIT.join('.')} or newer, which can be held to the checked address`);
  let pin: string[] = [];
  // git is handed the address exactly as checked, never the string as typed.
  let source = raw;
  if (!(o.allowFileGit === true && raw.startsWith('file://'))) {
    const url = checkUrl(raw);
    source = url.href;
    // The host must resolve to a public address, and git is held to that address.
    const address = await (o.resolve ?? (async (h: string) => (await lookup(h)).address))(url.hostname);
    if (!(o.allowAddress ?? ((ip: string) => !isPrivateAddress(ip)))(address)) refuse('its host resolves to a private address');
    pin = gitPin(url, address);
  }
  const dir = mkdtempSync(join(tmpdir(), 'aas-git-'));
  try {
    const env = { PATH: String(process.env.PATH), HOME: dir, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ASKPASS: '/bin/false', SSH_ASKPASS: '/bin/false' };
    const allow = o.allowFileGit === true ? 'file' : 'https';
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', '-c', 'http.followRedirects=false', '-c', 'protocol.allow=never', '-c', `protocol.${allow}.allow=always`, '-c', 'core.symlinks=false', '-c', 'http.sslVersion=tlsv1.2', '-c', 'http.proxy=', ...pin,
      'clone', '--depth', '1', '--no-recurse-submodules', '--no-tags', '--single-branch', '--branch', ref, '--', source, join(dir, 'r')], { env, stdio: 'ignore', timeout: o.timeoutMs ?? 120_000 });
    const file = join(dir, 'r', path);
    const st = lstatSync(file);
    if (!st.isFile()) refuse('the file in the repository is not a plain file');
    if (st.size > MAX_LIBRARY_BYTES) refuse(`it is over ${String(MAX_LIBRARY_BYTES)} bytes`);
    const commit = execFileSync('git', ['-C', join(dir, 'r'), 'rev-parse', 'HEAD'], { env, encoding: 'utf8' }).trim();
    return { text: readFileSync(file, 'utf8'), commit };
  } catch (e) {
    if (e instanceof AasFailure) throw e;
    return refuse('the repository could not be cloned, or has no such branch, tag or file');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
