import { useQuery } from '@tanstack/react-query';
import { getData } from './api';
import type { ConsoleData, Group, Pending, Project } from './types';
import { ts } from './format';

/** The Sentinel's picture of the machine, asked for every two seconds while the page is open. */
export function useConsole() {
  return useQuery({ queryKey: ['console'], queryFn: getData, refetchInterval: 2000, refetchIntervalInBackground: true, staleTime: 1000, retry: 1 });
}

export type Run = { readonly project: Project; readonly group: Group };
export type Decision = { readonly project: Project; readonly request: Pending };

export const allRuns = (d: ConsoleData | undefined): Run[] =>
  (d?.projects ?? []).flatMap((project) => project.groups.map((group) => ({ project, group })))
    .sort((a, b) => (ts(b.group.startedAt) || 0) - (ts(a.group.startedAt) || 0));

export const allDecisions = (d: ConsoleData | undefined): Decision[] =>
  (d?.projects ?? []).flatMap((project) => project.pending.map((request) => ({ project, request })))
    .sort((a, b) => ts(a.request.requestedAt) - ts(b.request.requestedAt));

export const findRun = (d: ConsoleData | undefined, project: string, group: string): Run | undefined =>
  allRuns(d).find((r) => r.project.project.name === project && r.group.id === group);

/** Only the work itself: a group's planning and goal checks are shown with it, not as tasks of their own. */
export const workTasks = (g: Group) => g.tasks.filter((t) => !t.id.startsWith('check-'));
