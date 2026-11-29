// The release passkey (decision log §72 ruling 1): a passkey in the founder's iCloud Keychain signs every release.
//   node scripts/release-passkey.mjs create <key>       the key ceremony: makes the passkey with Touch ID on a local
//                                                       page, and writes <key>.json (the credential) and <key>.anchor
//                                                       (what the installer trusts)
//   node scripts/release-passkey.mjs sign <key> <dir>   signs <dir>/SHA256SUMS with the passkey, on a local page,
//                                                       and writes <dir>/SHA256SUMS.sig
// The page is http://localhost:47100, the passkey's relying party `localhost`: each signature is made only there, with
// the user present and verified, and checked here before it is written. Nothing leaves this machine.
import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerPasskey, verifyAssertion } from '../packages/core/dist/index.js';

export const PORT = 47100;
export const RP_ID = 'localhost';
export const ORIGIN = `http://localhost:${String(PORT)}`;

const b64u = (b) => Buffer.from(b).toString('base64url');
const sha256 = (b) => createHash('sha256').update(b).digest();

/** What the installer trusts: the passkey's public key (SPKI, base64), its relying party and the signing page. */
export function anchorOf(cred) {
  return `webauthn-es256 ${Buffer.from(cred.publicKey, 'base64url').toString('base64')} ${RP_ID} ${ORIGIN}`;
}

/** The credential made at the ceremony, checked as a passkey that verifies its user. */
export function credentialFrom(response, challenge) {
  return registerPasskey(Buffer.from(response.attestationObject, 'base64url'), Buffer.from(response.clientDataJSON, 'base64url'), { origin: ORIGIN, rpId: RP_ID, challenge, requireUserVerification: true });
}

/** The challenge for a checksum list: its SHA-256, so the passkey signs exactly that list. */
export const challengeFor = (sums) => sha256(sums);

/**
 * The signature file: the assertion, checked against the credential before it is written, in lines the installer
 * reads with plain shell and openssl.
 */
export function signatureFrom(cred, response, sums) {
  const a = { credentialId: response.credentialId, authenticatorData: Buffer.from(response.authenticatorData, 'base64url'), clientDataJSON: Buffer.from(response.clientDataJSON, 'base64url'), signature: Buffer.from(response.signature, 'base64url') };
  verifyAssertion({ ...cred, signCount: 0 }, a, { origin: ORIGIN, rpId: RP_ID, challenge: challengeFor(sums), requireUserVerification: true });
  return ['aas-passkey-signature 1', `authenticatorData ${a.authenticatorData.toString('base64')}`, `clientDataJSON ${a.clientDataJSON.toString('base64')}`, `signature ${a.signature.toString('base64')}`, ''].join('\n');
}

const escapeHtml = (t) => String(t).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * What a signature covers, said in full: the checksum list's own SHA-256 and every file it names, so the Touch ID
 * that signs it is never given blind (security review, 2026-11-28). The same words go to the terminal.
 */
export function describeSums(sums) {
  return `SHA-256 of the checksum list: ${sha256(sums).toString('hex')}\n${sums.toString('utf8').trimEnd()}`;
}

/** The page: one button, one ceremony or one signature, its result posted back to this process. */
function page(kind, options) {
  return `<!doctype html><meta charset="utf-8"><title>AAS release passkey</title>
<body style="font: 16px system-ui; max-width: 40em; margin: 3em auto">
<h1>${kind === 'create' ? 'Create the AAS release passkey' : 'Sign the AAS release'}</h1>
<p>${kind === 'create' ? 'This makes the passkey that signs every AAS release. Save it in your iCloud Keychain.' : `This signs the checksum list ${escapeHtml(options.sums)}. Check that it is the release you built, as the terminal shows it too:`}</p>
${kind === 'create' ? '' : `<pre style="white-space: pre-wrap; border: 1px solid #888; border-radius: 8px; padding: 1em; font-size: 13px">${escapeHtml(options.described)}</pre>`}
<button id="go" style="font-size: 18px; padding: .5em 1em">${kind === 'create' ? 'Create with Touch ID' : 'Sign with Touch ID'}</button>
<p id="out"></p>
<script>
const d = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const e = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
document.getElementById('go').onclick = async () => {
  const out = document.getElementById('out');
  try {
    let body;
    ${kind === 'create'
    ? `const c = await navigator.credentials.create({ publicKey: { rp: { id: '${RP_ID}', name: 'AAS release' }, user: { id: d('${options.user}'), name: 'aas-release', displayName: 'AAS release' }, challenge: d('${options.challenge}'), pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { residentKey: 'required', userVerification: 'required' }, attestation: 'none' } });
    body = { attestationObject: e(c.response.attestationObject), clientDataJSON: e(c.response.clientDataJSON) };`
    : `const a = await navigator.credentials.get({ publicKey: { rpId: '${RP_ID}', challenge: d('${options.challenge}'), allowCredentials: [{ type: 'public-key', id: d('${options.credential}') }], userVerification: 'required' } });
    body = { credentialId: e(a.rawId), authenticatorData: e(a.response.authenticatorData), clientDataJSON: e(a.response.clientDataJSON), signature: e(a.response.signature) };`}
    const r = await fetch('/result', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    out.textContent = await r.text();
  } catch (err) { out.textContent = 'Not done: ' + err; }
};
</script>`;
}

/** Serves the page on localhost until one result is accepted; resolves then. */
export function serve(html, accept, port = PORT) {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      if (req.headers.host !== `localhost:${String(port)}`) return res.writeHead(421).end();
      if (req.method === 'GET' && req.url === '/') return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html);
      if (req.method !== 'POST' || req.url !== '/result') return res.writeHead(404).end();
      let text = '';
      req.on('data', (c) => {
        text += c;
        if (text.length > 64 * 1024) req.destroy();
      });
      req.on('end', () => {
        try {
          const said = accept(JSON.parse(text));
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(said);
          server.close();
          resolve();
        } catch (err) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end(`Refused: ${err.message}`);
        }
      });
    });
    server.on('error', reject);
    // On both loopback addresses: the browser may reach localhost on either, and no other process may hold the other.
    server.listen(port, '127.0.0.1', () => {
      const six = createServer((req, res) => server.emit('request', req, res));
      six.on('error', (err) => {
        server.close();
        reject(new Error(`another process holds [::1]:${String(port)} (${err.code ?? err.message}): stop it, then sign again`));
      });
      six.listen(port, '::1', () => {
        server.on('close', () => six.close());
        process.stdout.write(`Open ${ORIGIN} in Safari or Chrome on this Mac.\n`);
      });
    });
  });
}

export async function main(argv) {
  const [command, key, dir] = argv;
  if (command === 'create' && key !== undefined) {
    if (existsSync(`${key}.json`) || existsSync(`${key}.anchor`)) throw new Error(`${key}.json or ${key}.anchor exists: nothing is overwritten.`);
    const challenge = randomBytes(32);
    await serve(page('create', { challenge: b64u(challenge), user: b64u(randomBytes(16)) }), (r) => {
      const cred = credentialFrom(r, challenge);
      writeFileSync(`${key}.json`, `${JSON.stringify({ id: cred.id, publicKey: cred.publicKey, rpId: RP_ID, origin: ORIGIN }, null, 2)}\n`, { flag: 'wx' });
      writeFileSync(`${key}.anchor`, `${anchorOf(cred)}\n`, { flag: 'wx' });
      return `Made. Its fingerprint is ${sha256(Buffer.from(cred.publicKey, 'base64url')).toString('hex')}: publish it with the release.`;
    });
    return 0;
  }
  if (command === 'sign' && key !== undefined && dir !== undefined) {
    const cred = JSON.parse(readFileSync(`${key}.json`, 'utf8'));
    const sums = readFileSync(path.join(dir, 'SHA256SUMS'));
    const described = describeSums(sums);
    process.stdout.write(`About to sign:\n${described}\n`);
    await serve(page('sign', { challenge: b64u(challengeFor(sums)), credential: cred.id, sums: path.join(dir, 'SHA256SUMS'), described }), (r) => {
      writeFileSync(path.join(dir, 'SHA256SUMS.sig'), signatureFrom(cred, r, sums), { flag: 'wx' });
      return 'Signed. SHA256SUMS.sig is written.';
    });
    return 0;
  }
  process.stderr.write('usage: release-passkey.mjs create <key> | sign <key> <release folder>\n');
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
