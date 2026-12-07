import type { LucideIcon } from 'lucide-react';
import {
  ArrowRight, Ban, Check, CircleDot, Coins, FileText, Fingerprint, Flag, Inbox, Info, KeyRound, Layers, ListPlus, Package, Play,
  Scale, ShieldCheck, Sparkles, Tag, Target, Terminal, User, X, BadgeCheck,
} from 'lucide-react';
import { attemptName, groupOfId, taskName } from './format';
import { endingText, stateStatus, outcomeStatus, type Tone } from './status';
import type { Json, RecordEntry } from './types';

/**
 * The record in words: what each audit entry says to a person, how it looks, and what kind of entry it is (a
 * decision, the work, spend, trust, a fault, or a detail most people do not need).
 */
export type Kind = 'decision' | 'work' | 'spend' | 'trust' | 'fault' | 'detail';
export type Said = { readonly icon: LucideIcon; readonly tone: Tone; readonly text: string; readonly kind: Kind; readonly group: string | null };

type Body = Readonly<Record<string, Json>>;
const s = (v: Json | undefined): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const n = (v: Json | undefined): number => (typeof v === 'number' ? v : Number(v) || 0);

function requestWords(id: string): string {
  if (id.startsWith('start-')) return 'starting work';
  if (id.startsWith('run-plan-')) return `the plan for ${id.slice(9)}`;
  const j = /^judge-(.+)-[^-]+-[0-9a-f]{32}$/.exec(id);
  if (j?.[1] !== undefined) return `whether ${j[1]} met its goal`;
  if (id.startsWith('grant-')) return 'the project’s permissions';
  if (id.startsWith('price-')) return 'a model price';
  return `request ${id.slice(0, 28)}`;
}

const EVENTS: Record<string, (b: Body) => readonly [LucideIcon, Tone, string, Kind]> = {
  'approval.requested': (b) => [Inbox, 'attention', `Asked you about ${requestWords(s(b.request))}`, 'decision'],
  'approval.decided': (b) => [
    b.passkey === false ? (b.decision === 'approve' ? Check : Ban) : b.decision === 'approve' ? Fingerprint : Ban,
    b.decision === 'approve' ? 'success' : 'danger',
    `${b.decision === 'approve' ? 'You approved' : 'You denied'} ${requestWords(s(b.request))}${b.passkey === false ? '' : ' with your passkey'}`,
    'decision',
  ],
  'request.handled': (b) => [Check, 'neutral', `Carried out your decision on ${requestWords(s(b.request))}`, 'detail'],
  'group.created': (b) => [Layers, 'neutral', `Created ${s(b.group)}`, 'detail'],
  'group.started': (b) => [Play, 'running', `Started ${s(b.group)}`, 'work'],
  'group.moved': (b) => [ArrowRight, stateStatus(s(b.to)).tone, `${s(b.group)} is now ${stateStatus(s(b.to)).label.toLowerCase()}`, s(b.to) === 'active' ? 'detail' : 'work'],
  'group.ended': (b) => [b.how === 'succeeded' ? Flag : X, b.how === 'succeeded' ? 'success' : b.how === 'failed' ? 'danger' : 'neutral', `${s(b.group)} ${b.how === 'succeeded' ? 'succeeded' : stateStatus(s(b.how)).label.toLowerCase()}: ${endingText(s(b.reason)).toLowerCase()}`, 'work'],
  'task.created': (b) => [ListPlus, 'neutral', `Planned ${taskName(s(b.task))} in ${groupOfId(s(b.task)) ?? ''}`, 'work'],
  'task.moved': (b) => [ArrowRight, stateStatus(s(b.to)).tone, `Task ${taskName(s(b.task))} ${s(b.to) === 'active' ? 'began' : stateStatus(s(b.to)).label.toLowerCase()}`, s(b.to) === 'active' ? 'detail' : 'work'],
  'attempt.started': (b) => [Play, 'running', `Attempt ${attemptName(s(b.attempt))} started`, 'work'],
  'attempt.ended': (b) => [b.failed === true ? X : Check, b.failed === true ? 'danger' : 'success', `Attempt ${attemptName(s(b.attempt))} ${b.scanFailed === true ? 'ended, and its files could not be checked' : b.failed === true ? 'failed' : 'finished'}`, b.failed === true ? 'fault' : 'work'],
  'attempt.closed': (b) => {
    const o = outcomeStatus(s(b.outcome), false);
    return [o.tone === 'success' ? Check : X, o.tone, `Attempt ${attemptName(s(b.attempt))}: ${o.label.toLowerCase()}`, o.tone === 'success' ? 'work' : 'fault'];
  },
  'attempt.not_started': (b) => [X, 'danger', `Attempt ${attemptName(s(b.attempt))} did not start: ${s(b.why)}`, 'fault'],
  'attempt.changes': (b) => [FileText, 'neutral', `Attempt ${attemptName(s(b.attempt))} changed ${String(n(b.files))} file${n(b.files) === 1 ? '' : 's'}`, 'work'],
  'model.request': (b) => [Sparkles, n(b.status) !== 0 && n(b.status) !== 200 ? 'danger' : 'neutral', `Model call from ${attemptName(s(b.attempt))}${n(b.status) !== 0 && n(b.status) !== 200 ? `, answered ${String(n(b.status))}` : ''}`, 'spend'],
  'spend.recorded': (b) => [Coins, 'neutral', `${attemptName(s(b.attempt))} spent on ${s(b.model)}`, 'spend'],
  'action.reported': (b) => [Terminal, 'neutral', `${attemptName(s(b.attempt))} used ${s(b.tool)}`, 'work'],
  'goal.assessed': (b) => [b.passed === true ? Target : Scale, b.passed === true ? 'success' : 'neutral', `${s(b.group)} ${b.passed === true ? 'met its goal' : 'has not met its goal yet'}`, b.passed === true ? 'work' : 'detail'],
  'plan.accepted': (b) => [ListPlus, 'running', `The plan for ${s(b.group)} began`, 'work'],
  'plan.refused': (b) => [Ban, 'danger', `Refused the plan for ${s(b.group)}: ${s(b.why)}`, 'fault'],
  'grant.issued': () => [ShieldCheck, 'success', 'Issued the project’s permissions', 'trust'],
  'price.approved': (b) => [Tag, 'success', `Approved the price of ${s(b.model)}`, 'trust'],
  'price.recorded': (b) => [Tag, 'neutral', `Recorded a price for ${s(b.model)}`, 'trust'],
  'passkey.used': () => [Fingerprint, 'neutral', 'A passkey was used', 'detail'],
  'passkey.registered': () => [KeyRound, 'success', 'A passkey was registered', 'trust'],
  'library.written': (b) => [Package, 'neutral', `The library moved to revision ${s(b.revision)}`, 'trust'],
  'library.published': (b) => [BadgeCheck, 'success', `Released ${s(b.library)} ${s(b.releaseVersion)}`, 'trust'],
  'judgement.recorded': () => [Sparkles, 'neutral', 'Laya gave a second opinion', 'detail'],
  'session.opened': () => [User, 'neutral', 'Opened a page', 'detail'],
  'contract.awarded': (b) => [FileText, 'neutral', `Awarded a ${s(b.kind) || 'work'} contract`, 'detail'],
  'evidence.recorded': (b) => [CircleDot, 'neutral', `Kept evidence: ${s(b.kind).replace(/_/g, ' ')}`, 'detail'],
};

const FAULTY = /refus|denied|violat|rogue/;

export function humanize(e: RecordEntry): Said {
  const b = (e.body !== null && typeof e.body === 'object' && !Array.isArray(e.body) ? e.body : {}) as Body;
  const f = EVENTS[e.event];
  const bad = FAULTY.test(e.event);
  const [icon, tone, text, kind] = f !== undefined ? f(b) : ([bad ? Ban : Info, bad ? 'danger' : 'neutral', e.event.replace(/[._]/g, ' '), bad ? 'fault' : 'detail'] as const);
  const group = s(b.group) || groupOfId(s(b.task) || s(b.attempt)) || null;
  return { icon, tone, text, kind, group };
}
