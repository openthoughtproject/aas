import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs';
import path from 'node:path';
import type { KeyCustody } from '@aas/core';
import { AasFailure, isAcceptablePoint, seedCustody } from '@aas/core';

/**
 * File-based key custody until the keychain binding of Phase 3 (implementation plan, Phase 1). A key
 * directory is 0700 and a key file 0600, both owned by the current user, never a symlink and never a hard
 * link; checks are made on the open file descriptor, so nothing can be swapped between the check and the
 * read. Anything looser is refused rather than repaired: a key others could have read may be compromised.
 */

const NAME = /^[a-z][a-z0-9-]{0,40}$/;

function unsafe(message: string, target: string): never {
  throw new AasFailure('integrity.hash_mismatch', message, { path: target });
}

function checkMode(st: { mode: number; uid: number }, target: string, kind: string): void {
  if ((st.mode & 0o077) !== 0) unsafe(`The key ${kind} is readable by others.`, target);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) unsafe(`The key ${kind} belongs to another user.`, target);
}

function checkDirectory(dir: string): void {
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) unsafe('The key directory must be a real directory, not a link or a file.', dir);
  checkMode(st, dir, 'directory');
}

export function ensureKeyDirectory(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkDirectory(dir);
}

function keyPath(dir: string, name: string): string {
  if (!NAME.test(name)) throw new AasFailure('usage.invalid_argument', 'Key names are lowercase letters, digits and dashes.', { name });
  return path.join(dir, `${name}.key`);
}

function checkOpenFile(fd: number, file: string): void {
  const st = fstatSync(fd);
  if (!st.isFile()) unsafe('The key must be a regular file.', file);
  if (st.nlink !== 1) unsafe('The key file has other names (hard links).', file);
  checkMode(st, file, 'file');
}

/** Writes a new 32-byte seed. Never overwrites an existing key and never follows a link. */
export function writeKey(dir: string, name: string, seed: Uint8Array): void {
  if (seed.length !== 32) throw new AasFailure('usage.invalid_argument', 'A key seed is 32 bytes.', {});
  ensureKeyDirectory(dir);
  const file = keyPath(dir, name);
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    checkOpenFile(fd, file);
    writeSync(fd, Buffer.from(seed).toString('hex'));
    // On the disk before anything relies on it: a key renamed into place must never be lost to a power cut.
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Makes the folder's own entries (a new or renamed key) durable. */
export function syncKeyDirectory(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const PUBLIC = /^[a-z][a-z0-9-]{0,80}\.pub$/;

/** Writes a retired key's public half beside the keys, under the same rules as a key file, and durably. */
export function writePublicKey(dir: string, file: string, publicKey: Uint8Array): void {
  if (!PUBLIC.test(file) || publicKey.length !== 32) throw new AasFailure('usage.invalid_argument', 'A public key file is a plain name and 32 bytes.', { file });
  const target = path.join(dir, file);
  const fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    checkOpenFile(fd, target);
    writeSync(fd, `${Buffer.from(publicKey).toString('hex')}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads a retired key's public half under every check a key file gets (no link, one name, the owner's alone), and as a
 * valid Ed25519 point; undefined if it is anything else, so a planted or damaged file is never trusted.
 */
export function readPublicKey(dir: string, file: string): Buffer | undefined {
  if (!PUBLIC.test(file)) return undefined;
  const target = path.join(dir, file);
  let fd: number;
  try {
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    checkOpenFile(fd, target);
    const buffer = Buffer.alloc(66);
    const text = buffer.subarray(0, readSync(fd, buffer, 0, 66, 0)).toString('utf8').trim();
    if (!/^[0-9a-f]{64}$/.test(text)) return undefined;
    const key = Buffer.from(text, 'hex');
    return isAcceptablePoint(key) ? key : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

export function readKey(dir: string, name: string): Buffer {
  checkDirectory(dir);
  const file = keyPath(dir, name);
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return unsafe('The key file cannot be opened safely (missing, or a link).', file);
  }
  try {
    checkOpenFile(fd, file);
    const buffer = Buffer.alloc(65);
    const n = readSync(fd, buffer, 0, 65, 0);
    const text = buffer.subarray(0, n).toString('utf8');
    if (!/^[0-9a-f]{64}$/.test(text)) unsafe('The key file is not a 32-byte seed.', file);
    return Buffer.from(text, 'hex');
  } finally {
    closeSync(fd);
  }
}

/** File-backed key custody: the seed is read once, under the same checks as `readKey`, and never returned. */
export function fileCustody(dir: string, name: string): KeyCustody {
  return seedCustody(readKey(dir, name));
}
