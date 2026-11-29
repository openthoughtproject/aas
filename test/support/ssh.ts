import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * ssh-keygen without an agent: the key is read from its file. An agent forwarded into the Linux VM by OrbStack
 * sometimes drops the connection under load, and ssh-keygen then dies of SIGPIPE.
 */
const noAgent = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'SSH_AUTH_SOCK'));

/** Real OpenSSH keys and signatures for tests, made with the system's ssh-keygen. */
export function sshKey(name: string): { publicKey: string; sign: (text: string, namespace: string) => string } {
  const dir = mkdtempSync(join(tmpdir(), 'aas-ssh-'));
  const key = join(dir, name);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', key], { env: noAgent });
  return {
    publicKey: readFileSync(`${key}.pub`, 'utf8').trim(),
    sign: (text, namespace) => {
      const file = join(dir, `m-${randomBytes(8).toString('hex')}`);
      writeFileSync(file, text);
      execFileSync('ssh-keygen', ['-q', '-Y', 'sign', '-f', key, '-n', namespace, file], { env: noAgent });
      return readFileSync(`${file}.sig`, 'utf8');
    },
  };
}
