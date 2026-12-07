import type { Answer, ConsoleData } from './types';

/**
 * The console's session and its calls to the Sentinel (packages/service/src/console.ts). The session id is handed
 * over once in the URL's fragment by the one-time link, then kept for this tab only and sent in a header, never a
 * cookie (which every page on localhost would receive).
 */
const SESSION_KEY = 'aas-console';

function readSession(): string | null {
  try {
    const m = /^#s=([A-Za-z0-9_-]{43})$/.exec(location.hash);
    if (m?.[1] !== undefined) {
      sessionStorage.setItem(SESSION_KEY, m[1]);
      history.replaceState(null, '', `${location.pathname}#/`);
    }
    return sessionStorage.getItem(SESSION_KEY);
  } catch {
    return null;
  }
}

let session: string | null = readSession();
const listeners = new Set<() => void>();

/** Whether the session ended (expired, signed out, or the Sentinel restarted): the page then says how to open it again. */
export let signedOut = session === null;

export function onSignedOut(f: () => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

function endSession(): void {
  signedOut = true;
  session = null;
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // Storage unavailable: the in-memory state is enough.
  }
  for (const f of listeners) f();
}

/** A refusal from the Sentinel, with its code, shown to the person in its own words. */
export class Refusal extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

async function answer<T>(r: Response): Promise<T> {
  let out: Answer<T>;
  try {
    out = (await r.json()) as Answer<T>;
  } catch {
    throw new Refusal('internal.unexpected', 'The Sentinel sent an answer the console could not read.');
  }
  if (out.ok) return out.data;
  if (out.signedOut === true) endSession();
  throw new Refusal(out.error.code, out.error.message);
}

export async function getData(): Promise<ConsoleData> {
  const r = await fetch('/data', { cache: 'no-store', headers: { 'x-aas-session': session ?? '' } });
  return answer<ConsoleData>(r);
}

export async function post<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aas-session': session ?? '' }, body: JSON.stringify(body) });
  return answer<T>(r);
}

const fromB64 = (x: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(x.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const toB64 = (b: ArrayBuffer): string => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export type Challenge = { readonly challenge: string; readonly rpId: string; readonly allow: readonly string[] };
export type Assertion = { readonly credentialId: string; readonly authenticatorData: string; readonly clientDataJSON: string; readonly signature: string };

/** The browser's passkey prompt over a challenge the project made; what comes back goes to the project to check. */
export async function passkey(c: Challenge): Promise<Assertion> {
  const got = await navigator.credentials.get({
    publicKey: { challenge: fromB64(c.challenge), rpId: c.rpId, userVerification: 'required', allowCredentials: c.allow.map((id) => ({ type: 'public-key' as const, id: fromB64(id) })) },
  });
  if (!(got instanceof PublicKeyCredential) || !(got.response instanceof AuthenticatorAssertionResponse)) throw new Refusal('denied.presence_invalid', 'No passkey answered.');
  return { credentialId: got.id, authenticatorData: toB64(got.response.authenticatorData), clientDataJSON: toB64(got.response.clientDataJSON), signature: toB64(got.response.signature) };
}
