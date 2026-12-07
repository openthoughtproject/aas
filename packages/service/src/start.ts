import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Json, Timestamp } from '@aas/core';
import { AasFailure, canonicalise, cleanView } from '@aas/core';
import type { ProjectFile } from '@aas/library';
import type { GroupSpec } from '@aas/sentinel';
import { nextRun, parseBudget } from '@aas/sentinel';
import { MAX_VIEW_LINES, addRequest } from '@aas/store';

/**
 * `aas start <group>` (decision log §73): the group as aas.yaml writes it now, with the project's agent, made a request
 * the person asked for; or a goal, as a sentence, for the agent to plan the work for. The service decides it at once as
 * theirs, or, on a first start, with the grant and the price it needs (founder ruling, 2026-12-04); the group runtime
 * then awards exactly this (`startGroup`).
 */
export function requestStart(db: DatabaseSync, p: ProjectFile, name: Json | undefined, now: () => Timestamp, planned: { readonly hours?: Json; readonly budget?: Json } = {}): { request: string; group: string } {
  if (typeof name !== 'string') throw new AasFailure('usage.invalid_argument', 'Name a group from aas.yaml, or give a goal in quotes.', {});
  const written = (p.groups ?? []).find((x) => x.id === name);
  // A sentence is a goal the agent plans the work for (decision log §73); a single word names a group.
  const goal = written === undefined && /\s/.test(name.trim()) ? name.trim() : undefined;
  if (written === undefined && goal === undefined) throw new AasFailure('usage.invalid_argument', `aas.yaml has no group called ${name}. To have the agent plan the work, give a goal as a sentence in quotes.`, { group: name, groups: (p.groups ?? []).map((x) => x.id) });
  if (goal !== undefined && (goal.length > 500 || Array.from({ length: goal.length }, (_, i) => goal.charCodeAt(i)).some((c) => c < 0x20 || c === 0x7f))) throw new AasFailure('usage.invalid_argument', 'A goal is one plain sentence of at most 500 characters.', {});
  const hours = planned.hours ?? 2;
  const budget = planned.budget ?? '5.00 USD';
  if (goal !== undefined && (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > 720)) throw new AasFailure('usage.invalid_argument', 'Hours are a whole number, 1 to 720.', {});
  if (typeof budget !== 'string') throw new AasFailure('usage.invalid_argument', 'A budget is an amount and a currency, like "5.00 USD".', {});
  const g = written ?? { id: 'goal', purpose: goal as string, completion: 'terminal' as const, hours: hours as number, budget, goals: [{ id: 'goal', statement: goal as string }], tasks: [] };
  if (p.agent === undefined) throw new AasFailure('usage.invalid_argument', 'aas.yaml names no agent to do the work: add agent: { name, model }.', {});
  // With no grant yet, the start is approved together with the grant (decision log §84), and waits for it.
  parseBudget(g.budget);
  const run = nextRun(db, g.id);
  const spec: GroupSpec = { id: g.id, purpose: g.purpose, completion: g.completion, hours: g.hours, budget: g.budget, goals: g.goals, tasks: g.tasks, agent: p.agent, ...(goal === undefined ? {} : { planned: true as const }) };
  const fingerprint = createHash('sha256').update(canonicalise(spec as unknown as Json)).digest('hex');
  const view = (goal !== undefined ? [
    `Have ${p.agent.name} plan and do the work for this goal, as ${run}: ${goal}`,
    `Deadline: ${String(g.hours)} ${g.hours === 1 ? 'hour' : 'hours'}. Budget: ${g.budget}. Agent: ${p.agent.name}, model ${p.agent.model}.`,
    `It first reads the project, changing nothing, and proposes the tasks; ${p.autonomy === 'observe' ? 'you see them before any runs.' : 'they then run as proposed.'}`,
    'It works within the project\'s grant.',
  ] : [
    `Start ${g.completion === 'terminal' ? 'the group' : 'the standing group'} ${g.id} as ${run}: ${g.purpose}`,
    `${g.completion === 'terminal' ? 'Deadline' : 'Lease'}: ${String(g.hours)} ${g.hours === 1 ? 'hour' : 'hours'}. Budget: ${g.budget}. Agent: ${p.agent.name}, model ${p.agent.model}.`,
    'It works within the project\'s grant.',
    'Goals:',
    ...g.goals.map((x) => `- ${x.id}: ${x.statement}${x.check === undefined ? ' (you judge it)' : ` (checked by ${[x.check.program, ...x.check.args].join(' ')})`}`),
    'Tasks:',
    ...g.tasks.map((t) => `- ${t.id}: ${t.purpose} (for ${t.criteria.join(', ')})`),
  ]).map((l) => l.replace(/\s+/g, ' ')).join('\n');
  // You approve exactly what you see: a group too long to show whole is refused, never shown cut short.
  if (cleanView(view) !== view || view.split('\n').length > MAX_VIEW_LINES) throw new AasFailure('usage.invalid_argument', 'This group is too long to show you whole for approval: shorten its goals and tasks, or split it.', { group: g.id });
  const request = addRequest(db, {
    id: `start-${g.id}-${fingerprint.slice(0, 12)}-${randomBytes(3).toString('hex')}`, projectId: p.id, subject: { ask: 'start', group: g.id, spec: spec as unknown as Json, fingerprint },
    view, requestedBy: { human: true }, requestedAt: now(), preset: p.autonomy,
  });
  return { request, group: run };
}
