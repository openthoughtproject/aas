import type { Json } from '../json.js';
import { fingerprint } from '../canonical/domain.js';
import type { KeyCustody } from '../crypto/custody.js';
import type { Signature, VerifyKeys } from '../crypto/signatures.js';
import { verify } from '../crypto/signatures.js';
import type { Timestamp } from '../wall/window.js';

/**
 * Approval requests and decisions (catalogue "Approval request and approval"; decision log §18, §26, §32).
 * A request carries the view the human is shown, cleaned so it cannot drive a terminal or mislead a reader,
 * and its hash fixes exactly that view. A decision cites the hash, carries the presence proof's credential
 * and counter, and is signed by the Sentinel, so it can be checked later without the browser.
 */

export type ApprovalRequest = {
  readonly id: string;
  readonly projectId: string;
  readonly subject: Json;
  /** What the human is shown, already cleaned with `cleanView`. */
  readonly view: string;
  readonly requestedBy: Json;
  readonly requestedAt: Timestamp;
  readonly preset: 'observe' | 'supervised' | 'autonomous';
};

export type Decision = 'approve' | 'deny';

export type ApprovalRecord = {
  readonly requestId: string;
  readonly requestHash: string;
  readonly decision: Decision;
  readonly decidedAt: Timestamp;
  readonly credentialId: string;
  readonly signCount: number;
  readonly signature: Signature;
};

/** The most a view may hold, in characters. */
export const MAX_VIEW = 8000;

/**
 * Cleans text for terminals and renderers: escape sequences and other control characters (but line breaks
 * and tabs), bidirectional overrides and isolates, and zero-width characters are removed; the rest is
 * normalised (NFC) and cut to `MAX_VIEW`.
 */
// Built from escape strings: the patterns match control and invisible characters, which never appear raw here.
/* eslint-disable no-control-regex -- matching control characters is the purpose of these patterns */
const CSI = new RegExp('\\u001b\\[[0-?]*[ -/]*[@-~]', 'g');
const OSC = new RegExp('\\u001b\\][^\\u0007\\u001b]*(\\u0007|\\u001b\\\\)', 'g');
const CONTROL = new RegExp('[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f]', 'g');
/* eslint-enable no-control-regex */
const INVISIBLE = new RegExp('[\\u00ad\\u061c\\u115f\\u1160\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\u3164\\ufeff\\uffa0\\ufff9-\\ufffb]|\\u034f|\\u17b4|\\u17b5|\\u180b|\\u180c|\\u180d|\\u180e|\\u180f|\\udb40[\\udc00-\\udc7f]', 'g');

/** The same cleaning with no length limit: for whatever a command prints to a terminal (ASVS V1.1.2). */
export function cleanTerminal(text: string): string {
  return text.replace(CSI, '').replace(OSC, '').replace(CONTROL, '').replace(INVISIBLE, '').normalize('NFC');
}

export function cleanView(text: string): string {
  return cleanTerminal(text).slice(0, MAX_VIEW);
}

export function requestHashOf(r: ApprovalRequest): string {
  return fingerprint('record/approval_request', { id: r.id, projectId: r.projectId, subject: r.subject, view: r.view, requestedBy: r.requestedBy, requestedAt: r.requestedAt, preset: r.preset });
}

const decisionBody = (d: Omit<ApprovalRecord, 'signature'>): Json => ({
  requestId: d.requestId, requestHash: d.requestHash, decision: d.decision, decidedAt: d.decidedAt, credentialId: d.credentialId, signCount: d.signCount,
});

export function signDecision(d: Omit<ApprovalRecord, 'signature'>, custody: KeyCustody): ApprovalRecord {
  return { ...d, signature: custody.sign('approval.decision', decisionBody(d)) };
}

export function verifyDecision(d: ApprovalRecord, sentinelKey: VerifyKeys): boolean {
  return verify('approval.decision', decisionBody(d), d.signature, sentinelKey);
}
