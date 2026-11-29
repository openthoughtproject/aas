import { connect } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';

/** Shared by the real-agent tests: the control socket, the approval page, and what an attempt left behind. */

export function ask(path: string, request: object): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let text = '';
    socket.on('data', (d) => {
      text += d.toString();
      if (text.includes('\n')) {
        socket.end();
        resolve(JSON.parse(text.slice(0, text.indexOf('\n'))) as Record<string, unknown>);
      }
    });
    socket.on('error', reject);
    socket.write(`${JSON.stringify(request)}\n`);
  });
}

export async function openLink(link: string): Promise<{ session: string; data: Record<string, unknown> }> {
  const html = await (await fetch(link, { redirect: 'manual' })).text();
  const data = JSON.parse(/<script type="application\/json" id="data">(.*?)<\/script>/s.exec(html)?.[1] ?? '{}') as Record<string, unknown>;
  return { session: typeof data.session === 'string' ? data.session : '', data };
}

export const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
export const post = (url: string, session: string, origin: string, body: object) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aas-session': session, origin }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<{ ok: boolean }>);

export function capture(child: { stdout: NodeJS.ReadableStream | null; stderr: NodeJS.ReadableStream | null; on: (e: 'close', f: () => void) => unknown }) {
  let out = '';
  child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr?.on('data', (d: Buffer) => (out += d.toString()));
  const exited = new Promise<void>((resolve) => child.on('close', resolve));
  return { out: () => out, exited };
}

export const events = (db: DatabaseSync) => (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((e) => JSON.parse(e.body) as { event: string; tool?: string });

