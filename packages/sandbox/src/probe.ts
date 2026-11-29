import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalPath } from '@aas/core';
import type { Platform } from './launch.js';
import { checkHelper, devicePaths, helperArguments, systemRoots } from './launch.js';
import type { SandboxPolicy } from './policy.js';

/**
 * The startup capability probe (decision log §22): the helper reports what this machine offers, and
 * then a real confined process must be refused a file it was not granted and allowed one it was. There
 * is no silent downgrade: anything short of that is "unavailable", and AAS runs propose-only.
 */

export type ProbeReport = {
  readonly platform: Platform;
  readonly landlockAbi: number | null;
  readonly minLandlockAbi: number;
  readonly seccomp: boolean;
  readonly seatbelt: boolean;
  readonly usable: boolean;
};

export type SandboxStatus = { readonly usable: true; readonly report: ProbeReport } | { readonly usable: false; readonly reason: string };
export type Isolation = 'standard' | 'basic' | 'propose_only';

const KEYS = ['platform', 'landlock_abi', 'landlock_min_abi', 'seccomp', 'seatbelt', 'usable'] as const;
const flag = (v: string): boolean | undefined => (v === 'true' ? true : v === 'false' ? false : undefined);
const count = (v: string): number | undefined => (/^(0|[1-9][0-9]{0,8})$/.test(v) ? Number(v) : undefined);

/** Reads the helper's report strictly: exactly these keys, in this order, with valid values. */
export function parseProbe(text: string): ProbeReport | undefined {
  const lines = text.split('\n');
  if (lines.length !== KEYS.length + 1 || lines.at(-1) !== '') return undefined;
  const values = KEYS.map((key, i) => {
    const line = lines[i] ?? '';
    return line.startsWith(`${key}=`) ? line.slice(key.length + 1) : undefined;
  });
  const [platform, abi, minAbi, seccomp, seatbelt, usable] = values;
  const report = {
    platform: platform === 'linux' || platform === 'macos' ? platform : undefined,
    landlockAbi: abi === 'none' ? null : count(abi ?? ''),
    minLandlockAbi: count(minAbi ?? ''),
    seccomp: flag(seccomp ?? ''),
    seatbelt: flag(seatbelt ?? ''),
    usable: flag(usable ?? ''),
  };
  if (Object.values(report).some((v) => v === undefined)) return undefined;
  return report as ProbeReport;
}

type Run = (file: string, args: readonly string[]) => Promise<{ code: number; stdout: string }>;

const run: Run = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { env: {}, timeout: 10_000, encoding: 'utf8' }, (error, stdout) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : -1;
      resolve({ code, stdout });
    });
  });

/** Probes the helper and proves enforcement with a real confined process. */
export async function probeSandbox(helper: string, platform: Platform, exec: Run = run): Promise<SandboxStatus> {
  try {
    checkHelper(helper);
  } catch (e) {
    return { usable: false, reason: (e as Error).message };
  }
  const probe = await exec(helper, ['probe']);
  const report = parseProbe(probe.stdout);
  if (report === undefined) return { usable: false, reason: 'The sandbox helper did not report its capabilities.' };
  if (report.platform !== platform) return { usable: false, reason: `The sandbox helper was built for ${report.platform}, not ${platform}.` };
  if (!report.usable || probe.code !== 0) {
    const reason = platform === 'linux'
      ? `Linux needs Landlock ABI ${String(report.minLandlockAbi)} or later and seccomp filters; this kernel offers ABI ${String(report.landlockAbi ?? 'none')}${report.seccomp ? '' : ' and no seccomp filters'}.`
      : 'macOS needs /usr/bin/sandbox-exec, which is missing.';
    return { usable: false, reason };
  }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-probe-')));
  try {
    const project = join(dir, 'project');
    const granted = join(project, 'granted');
    const outside = join(dir, 'outside');
    mkdirSync(project);
    mkdirSync(join(dir, 'tmp'));
    writeFileSync(granted, 'granted\n');
    writeFileSync(outside, 'outside\n');
    const policy: SandboxPolicy = {
      projectRoot: canonicalPath(project),
      read: [canonicalPath(project)],
      write: [],
      system: systemRoots(platform),
      devices: devicePaths(),
      tmp: canonicalPath(join(dir, 'tmp')),
      env: {},
      limits: { files: 64, cpuSeconds: 5, fileSizeBytes: 1024, processes: 100_000 },
      channels: [],
    };
    const cat = canonicalPath(realpathSync('/bin/cat'));
    const cwd = canonicalPath(project);
    const allowed = await exec(helper, helperArguments(platform, policy, { program: cat, args: [granted], cwd }));
    const refused = await exec(helper, helperArguments(platform, policy, { program: cat, args: [outside], cwd }));
    if (allowed.code !== 0 || allowed.stdout !== 'granted\n') return { usable: false, reason: 'A sandboxed process could not read a file it was granted.' };
    if (refused.code === 0 || refused.stdout.includes('outside')) return { usable: false, reason: 'A sandboxed process read a file it was not granted: the sandbox is not enforcing.' };
    return { usable: true, report };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The isolation level (§22): Standard when the Sentinel has its own service account, Basic when it shares
 * the human's, and propose-only when no sandbox works. Never "unprotected".
 */
export function isolationFor(status: SandboxStatus, serviceAccount: boolean): Isolation {
  if (!status.usable) return 'propose_only';
  return serviceAccount ? 'standard' : 'basic';
}
