/**
 * Standard mode's fixed places (docs/standard-mode-design.md), shared by the Sentinel and the command line so they
 * never disagree. None comes from the environment: the mode record is root's, and so are these folders' parents.
 */
export type StandardPaths = {
  /** The root-owned mode record. */
  readonly mode: string;
  /** The Sentinel's state: keys, machine database, project databases (its account's alone). */
  readonly state: string;
  /** The sockets, reachable by the human's group. */
  readonly run: string;
  /** The machine-wide Laya bundle. */
  readonly models: string;
};

export function standardPaths(platform: string): StandardPaths {
  if (platform === 'darwin') {
    const base = '/Library/Application Support/AAS';
    return { mode: `${base}/mode`, state: `${base}/state`, run: `${base}/run`, models: `${base}/models` };
  }
  return { mode: '/etc/aas/mode', state: '/var/lib/aas', run: '/run/aas', models: '/var/lib/aas/models' };
}
