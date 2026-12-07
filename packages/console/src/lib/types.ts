/**
 * What the Sentinel sends the console (GET /data): mirrors packages/service/src/console-data.ts and the machine part
 * of host.ts. Everything is plain data, shown as text; a request's `view` is exactly what a passkey would sign.
 */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [k: string]: Json };

export type Change = { readonly path: string; readonly change: string; readonly text: boolean; readonly count?: number };

export type Attempt = {
  readonly id: string;
  readonly number: number;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly outcome: string | null;
  readonly why: string | null;
  readonly spent: string;
  readonly changes: readonly Change[];
};

export type Task = { readonly id: string; readonly purpose: string; readonly state: string; readonly attempts: readonly Attempt[] };

export type Group = {
  readonly id: string;
  readonly purpose: string;
  readonly state: string;
  readonly completion: string;
  readonly deadline: string | null;
  readonly startedAt: string | null;
  readonly spent: string;
  readonly budget: string | null;
  readonly currency: string;
  readonly ended: { readonly how: string; readonly reason: string; readonly at: string } | null;
  readonly goals: readonly { readonly id: string; readonly statement: string; readonly check: string | null }[];
  readonly tasks: readonly Task[];
};

export type Pending = {
  readonly id: string;
  readonly ask: string;
  readonly group: string | null;
  readonly view: string;
  readonly requestedAt: string;
  readonly requestHash: string;
  /** Whether deciding it needs a passkey (authority) or only the person's word (routine work): the Sentinel's say. */
  readonly passkey?: boolean;
};

export type RecordEntry = { readonly seq: number; readonly at: string; readonly event: string; readonly body: Json };

export type Project = {
  readonly project: {
    readonly id: string;
    readonly name: string;
    readonly autonomy: string;
    readonly written: readonly { readonly id: string; readonly purpose: string; readonly hours: number; readonly budget: string }[];
    readonly agent: { readonly name: string; readonly model: string } | null;
    readonly grant: { readonly read: readonly string[]; readonly write: readonly string[]; readonly network: Json } | null;
  };
  readonly pending: readonly Pending[];
  readonly groups: readonly Group[];
  readonly record: readonly RecordEntry[];
  readonly prices: readonly { readonly model: string; readonly currency: string; readonly input: string; readonly output: string; readonly at: string }[];
  readonly day: { readonly calls: readonly number[]; readonly spent: readonly { readonly currency: string; readonly amount: string }[] };
};

export type Machine = {
  readonly node: string;
  readonly isolation: string;
  readonly engine: string | null;
  readonly agents: readonly { readonly name: string; readonly model: string | null }[];
  readonly passkeys: number;
};

export type ConsoleData = { readonly machine: Machine; readonly projects: readonly Project[] };

/** Every answer from the Sentinel's console API. */
export type Answer<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: { readonly code: string; readonly message: string }; readonly signedOut?: boolean };
