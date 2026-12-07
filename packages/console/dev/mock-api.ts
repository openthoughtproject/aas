import type { Plugin } from 'vite';
import { fixture } from './fixture.ts';
import type { ConsoleData } from '../src/lib/types.ts';

/**
 * `pnpm dev` only: answers the console's API from fixture data, so the app can be designed without a Sentinel.
 * GET /__mock?mode=fresh starts a machine that is not set up yet, to walk through setup; mode=full goes back.
 */
export function mockApi(): Plugin {
  let fresh = false;
  let agents: ConsoleData['machine']['agents'] = [];
  let projects: ConsoleData['projects'] = [];
  let passkeys = 0;
  const data = (): ConsoleData => (fresh ? { machine: { ...fixture.machine, agents, passkeys }, projects } : fixture);
  return {
    name: 'aas-mock-api',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? '';
        const reply = (d: unknown): void => {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, data: d }));
        };
        if (url.startsWith('/__mock')) {
          fresh = url.includes('mode=fresh');
          agents = [];
          projects = [];
          passkeys = 0;
          reply({ fresh });
          return;
        }
        if (url === '/data') {
          reply(data());
          return;
        }
        if (req.method !== 'POST') {
          next();
          return;
        }
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          const b = JSON.parse(body || '{}') as Record<string, string>;
          if (url === '/setup') {
            if (b.op === 'detect') {
              reply({ isolation: 'standard', agentHost: true, agents: [
                { name: 'claude-code', label: 'Claude Code', provider: 'Anthropic', keyHint: 'sk-ant-', install: 'https://docs.anthropic.com/en/docs/claude-code', found: '/Users/ashraf/.local/bin/claude', setUp: agents.some((a) => a.name === 'claude-code'), model: 'claude-sonnet-5-5' },
                { name: 'codex', label: 'Codex', provider: 'OpenAI', keyHint: 'sk-', install: 'https://developers.openai.com/codex', found: null, setUp: agents.some((a) => a.name === 'codex'), model: 'gpt-5.6-sol' },
              ] });
              return;
            }
            if (b.op === 'connect') {
              agents = [...agents, { name: b.name ?? '', model: b.model ?? null }];
              reply({ agent: b.name });
              return;
            }
            if (b.op === 'folders') {
              const home = '/Users/ashraf';
              const path = b.path ?? home;
              const names = path === home ? ['code', 'Desktop', 'Documents', 'Downloads'] : path.endsWith('/code') ? ['billing-service', 'docs-site', 'infra', 'love-story'] : ['src', 'test', 'docs'];
              reply({ path, home, parent: path === home ? null : path.split('/').slice(0, -1).join('/'), folders: names.map((n) => ({ name: n, path: `${path}/${n}`, git: path.endsWith('/code'), project: n === 'docs-site' })) });
              return;
            }
            if (b.op === 'project') {
              const p = fixture.projects[0];
              if (p !== undefined) projects = [{ ...p, project: { ...p.project, name: b.name ?? 'project', id: 'new1' }, groups: [], pending: [], record: [] }];
              reply({ project: b.name, id: 'new1' });
              return;
            }
            if (b.op === 'register') {
              passkeys = 1;
              reply({ url: 'about:blank' });
              return;
            }
          }
          if (url === '/diff') {
            reply({ path: 'src/webhooks/retry.ts', before: null, after: "export function backoff(attempt: number): number {\n  const cap = 30_000;\n  const base = 250 * 2 ** attempt;\n  return Math.random() * Math.min(cap, base);\n}\n" });
            return;
          }
          reply({ request: 'r1', group: 'goal-15', requests: [] });
        });
      });
    },
  };
}
