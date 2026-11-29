import { describe, expect, it } from 'vitest';
import type { AgentWritablePath } from '@aas/core';
import { AasFailure, canonicalPath } from '@aas/core';
import type { EntryKind, SandboxPolicy, TreeReader } from '../src/index.js';
import {
  MAX_ENTRIES, anyCase, checkPolicy, helperArguments, holes, isolationFor, linuxRules, parseProbe, regexEscape, seatbeltProfile,
} from '../src/index.js';

const p = (s: string) => canonicalPath(s);
const w = (s: string) => canonicalPath(s) as AgentWritablePath;

/** A fake filesystem: paths ending in "/" are directories. */
function tree(paths: readonly string[]): TreeReader {
  const kinds = new Map<string, EntryKind>();
  for (const raw of paths) {
    const isDir = raw.endsWith('/');
    const path = isDir ? raw.slice(0, -1) : raw.replace(/@$/, '');
    kinds.set(path, isDir ? 'dir' : raw.endsWith('@') ? 'symlink' : 'file');
    for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) kinds.set(path.slice(0, at), 'dir');
  }
  return {
    kind: (path) => kinds.get(path) ?? 'missing',
    list: (dir) => [...kinds].filter(([k]) => k.startsWith(`${dir}/`) && !k.slice(dir.length + 1).includes('/')).map(([k, kind]) => ({ name: k.slice(dir.length + 1), kind })),
  };
}

const base: SandboxPolicy = {
  projectRoot: p('/p'), read: [], write: [], system: [p('/usr')], devices: [p('/dev/null')], tmp: p('/t'),
  env: { PATH: '/usr/bin' }, limits: { files: 64, cpuSeconds: 10, fileSizeBytes: 1000, processes: 50 }, channels: [],
};

function failure(fn: () => unknown): { code: string; message: string } {
  try {
    fn();
  } catch (e) {
    return { code: (e as AasFailure).code, message: (e as AasFailure).message };
  }
  return { code: 'none', message: '' };
}

describe('policy checks', () => {
  it('accepts a sound policy', () => {
    expect(() => checkPolicy({ ...base, read: [p('/p')], write: [w('/p/src')] })).not.toThrow();
  });

  it.each([
    ['a quote in a path', { read: [p('/p/a"b')] }, 'quotes, backslashes or control characters'],
    ['a newline in a path', { read: [p('/p/a\nb')] }, 'quotes, backslashes or control characters'],
    ['a write grant outside the project', { write: [w('/q')] }, 'inside the project'],
    ['a write grant on a protected path', { write: [w('/p/.git')] }, 'inside the project'],
    ['a read grant outside the project', { read: [p('/home/u')] }, 'inside the project'],
    ['a read grant on the whole disk', { read: [p('/')] }, 'inside the project'],
    ['a read grant under a protected name', { read: [p('/p/.env.d/x')] }, 'inside the project'],
    ['a temporary directory inside the project', { tmp: p('/p/tmp') }, 'outside the project'],
    ['a temporary directory above the project', { tmp: p('/') }, 'outside the project'],
    ['a system root over the project', { system: [p('/')] }, 'outside the project'],
    ['a bad environment name', { env: { 'A-B': 'x' } }, 'identifiers'],
    ['a NUL in an environment value', { env: { A: 'x\0' } }, 'identifiers'],
    ['a zero limit', { limits: { ...base.limits, files: 0 } }, 'positive integer'],
    ['a fractional limit', { limits: { ...base.limits, cpuSeconds: 1.5 } }, 'positive integer'],
    ['a lower-case channel name', { channels: ['gateway'] }, 'distinct upper-case identifiers'],
    ['a channel named twice', { channels: ['GATEWAY', 'GATEWAY'] }, 'distinct upper-case identifiers'],
    ['an environment that sets a channel variable', { channels: ['GATEWAY'], env: { AAS_GATEWAY_FD: '9' } }, 'channel\'s own variable'],
  ])('refuses %s', (_name, change, reason) => {
    const f = failure(() => checkPolicy({ ...base, ...change }));
    expect(f.code).toBe('usage.invalid_argument');
    expect(f.message).toContain(reason);
  });

  it('checks protected names from the project root down, so a project may live under a folder like .aas', () => {
    expect(() => checkPolicy({ ...base, projectRoot: p('/home/u/.aas/p'), tmp: p('/t'), read: [p('/home/u/.aas/p')] })).not.toThrow();
  });
});

describe('Landlock rules', () => {
  it('grants a tree with no protected entry as one rule', () => {
    const rules = linuxRules({ ...base, write: [w('/p/src')] }, tree(['/p/src/a.ts', '/p/src/b/']));
    expect(rules).toEqual([['read', '/usr'], ['device', '/dev/null'], ['write', '/t'], ['write', '/p/src']]);
  });

  it('cuts every protected entry out of a grant, however deep', () => {
    const fs = tree(['/p/.env', '/p/.git/config', '/p/README.md', '/p/src/a.ts', '/p/app/.env.local', '/p/app/main.ts', '/p/docs/', '/p/link@']);
    expect(linuxRules({ ...base, read: [p('/p')] }, fs).slice(3)).toEqual([
      ['list', '/p'], ['read', '/p/README.md'], ['read', '/p/src'], ['list', '/p/app'], ['read', '/p/app/main.ts'], ['read', '/p/docs'],
    ]);
    expect(linuxRules({ ...base, write: [w('/p')] }, fs).slice(3)).toEqual([
      ['list-create', '/p'], ['write', '/p/README.md'], ['write', '/p/src'], ['list-create', '/p/app'], ['write', '/p/app/main.ts'], ['write', '/p/docs'],
    ]);
  });

  it('grants nothing for a missing path or a symlink, and refuses a grant along a protected path', () => {
    const fs = tree(['/p/.git/objects/x', '/p/l@']);
    expect(linuxRules({ ...base, read: [p('/p/l'), p('/p/none')] }, fs)).toHaveLength(3);
    expect(failure(() => linuxRules({ ...base, read: [p('/p/.git/objects')] }, fs)).code).toBe('usage.invalid_argument');
  });

  it('refuses a granted tree too large to confine precisely', () => {
    const big: TreeReader = { kind: () => 'dir', list: () => Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => ({ name: `f${String(i)}`, kind: 'file' as const })) };
    expect(failure(() => linuxRules({ ...base, read: [p('/p')] }, big))).toEqual({ code: 'unavailable.sandbox', message: 'The granted tree is too large to confine precisely.' });
  });
});

describe('Seatbelt profile', () => {
  it('escapes regular expressions and matches protected names in any case', () => {
    expect(regexEscape('/a.b(c)[d]+e*')).toBe('/a\\.b\\(c\\)\\[d\\]\\+e\\*');
    expect(anyCase('.git')).toBe('\\.[Gg][Ii][Tt]');
    const re = new RegExp(holes(p('/p.x')));
    for (const hit of ['/p.x/.git', '/p.x/a/.GIT/config', '/p.x/.env', '/p.x/.env.local', '/p.x/b/AAS.yaml', '/p.x/x.library.yaml', '/p.x/.aas/db']) expect(re.test(hit), hit).toBe(true);
    for (const miss of ['/p.x/src/a.ts', '/pqx/.git', '/p.x/git', '/p.x/my.env', '/p.x/aas.yml']) expect(re.test(miss), miss).toBe(false);
  });

  it('denies by default, grants the policy, and puts the protected denials last', () => {
    const profile = seatbeltProfile({ ...base, read: [p('/p')], write: [w('/p/src')], system: [p('/usr'), p('/System')] });
    const lines = profile.trimEnd().split('\n');
    expect(lines.slice(0, 2)).toEqual(['(version 1)', '(deny default)']);
    expect(lines).toContain('(allow file-read* (subpath "/usr") (subpath "/System"))');
    expect(lines).toContain('(allow file-read* file-write-data file-ioctl (literal "/dev/null"))');
    expect(lines).toContain('(allow file-read* file-write* (subpath "/t"))');
    expect(lines).toContain('(allow file-read* (subpath "/p"))');
    expect(lines).toContain('(allow file-read* file-write* (subpath "/p/src"))');
    expect(lines.at(-1)).toBe(`(deny file-read* file-write* (regex #"${holes(p('/p'))}") (regex #"${holes(p('/t'))}"))`);
    expect(lines).toContain('(allow process-exec (subpath "/System") (subpath "/p") (subpath "/t") (subpath "/usr"))');
    expect(profile).not.toMatch(/network|mach-lookup/);
    // The launchctl denial comes after the exec allowance, so it wins.
    expect(lines.indexOf('(deny process-exec (literal "/bin/launchctl"))')).toBeGreaterThan(lines.findIndex((l) => l.startsWith('(allow process-exec')));
  });

  it('leaves out empty sections, and still cuts protected names out of the temporary directory', () => {
    const profile = seatbeltProfile({ ...base, system: [], devices: [] });
    expect(profile).not.toContain('(allow file-read* (subpath');
    expect(profile.trimEnd().split('\n').at(-1)).toBe(`(deny file-read* file-write* (regex #"${holes(p('/t'))}"))`);
    expect(profile).toContain('(allow process-exec (subpath "/t"))');
  });
});

describe('helper arguments', () => {
  const request = { program: p('/bin/cat'), args: ['a', 'b'], cwd: p('/p') };
  const policy: SandboxPolicy = { ...base, write: [w('/p/src')], env: { B: '2', A: '1' }, channels: ['GATEWAY'] };
  const limits = ['--limit', 'files=64', '--limit', 'cpu=10', '--limit', 'file-size=1000', '--limit', 'processes=50'];

  it('sends the relay port to the Linux supervisor, and puts it in the macOS profile', () => {
    const withRelay = { ...policy, relayPort: 47811 };
    expect(helperArguments('linux', withRelay, request, tree([]))).toContain('127.0.0.1:47811');
    expect(helperArguments('linux', policy, request, tree([]))).not.toContain('--allow-connect');
    const profile = seatbeltProfile(withRelay);
    expect(profile).toContain('(allow network-outbound (remote ip "localhost:47811"))');
    expect(seatbeltProfile(policy)).not.toContain('network-outbound');
    expect(failure(() => checkPolicy({ ...policy, relayPort: 70000 })).message).toContain('between 1 and 65535');
  });

  it('grants the program its own /proc entry and three counters only when asked', () => {
    const rules = linuxRules({ ...base, selfInfo: true }, tree([]));
    expect(rules.filter(([, p]) => p.startsWith('/proc'))).toEqual([['read', '/proc/self'], ['read', '/proc/cpuinfo'], ['read', '/proc/meminfo'], ['read', '/proc/stat']]);
    expect(linuxRules(base, tree([])).some(([, p]) => p.startsWith('/proc'))).toBe(false);
  });

  it('sends the memory limit to Linux only', () => {
    const withMemory = { ...policy, limits: { ...policy.limits, memoryBytes: 1 << 30 } };
    expect(helperArguments('linux', withMemory, request, tree([]))).toContain('memory=1073741824');
    expect(helperArguments('macos', withMemory, request, tree([]))).not.toContain('memory=1073741824');
  });

  it('lists Linux rules, the sorted environment and the limits, then the program', () => {
    expect(helperArguments('linux', policy, request, tree(['/p/src/a']))).toEqual([
      'launch', '--path', 'read:/usr', '--path', 'device:/dev/null', '--path', 'write:/t', '--path', 'write:/p/src',
      '--env', 'A=1', '--env', 'AAS_GATEWAY_FD=3', '--env', 'B=2', '--cwd', '/p', '--keep-fd', '3', ...limits, '--', '/bin/cat', 'a', 'b',
    ]);
  });

  it('hands macOS the profile instead of rules', () => {
    const args = helperArguments('macos', policy, request, tree([]));
    expect(args.slice(0, 3)).toEqual(['launch', '--seatbelt-profile', seatbeltProfile(policy)]);
    expect(args).not.toContain('--path');
  });

  it('checks the policy first', () => {
    expect(failure(() => helperArguments('linux', { ...base, channels: ['bad name'] }, request)).code).toBe('usage.invalid_argument');
  });
});

describe('probe report and isolation', () => {
  const ok = 'platform=linux\nlandlock_abi=10\nlandlock_min_abi=6\nseccomp=true\nseatbelt=false\nusable=true\n';

  it('reads the report strictly', () => {
    expect(parseProbe(ok)).toEqual({ platform: 'linux', landlockAbi: 10, minLandlockAbi: 6, seccomp: true, seatbelt: false, usable: true });
    expect(parseProbe(ok.replace('landlock_abi=10', 'landlock_abi=none'))?.landlockAbi).toBeNull();
    for (const bad of ['', ok.trimEnd(), `${ok}x\n`, ok.replace('linux', 'windows'), ok.replace('=10', '=010'), ok.replace('seccomp=true', 'seccomp=yes'), ok.replace('seatbelt=', 'sandbox='), ok.replace('usable=true', 'usable=1')]) {
      expect(parseProbe(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it('never runs unprotected: no sandbox means propose-only', () => {
    const report = parseProbe(ok);
    if (report === undefined) throw new Error('unreachable');
    expect(isolationFor({ usable: true, report }, true)).toBe('standard');
    expect(isolationFor({ usable: true, report }, false)).toBe('basic');
    expect(isolationFor({ usable: false, reason: 'x' }, true)).toBe('propose_only');
  });
});

