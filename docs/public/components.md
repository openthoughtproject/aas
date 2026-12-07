# The parts of AAS

This page names everything AAS is made of, and what each part does. The [overview](overview.md) shows how the
parts work together; this page is the reference you come back to.

Everything in AAS is one of three things:
- a **definition**, which says what something is (an agent, a tool, a group of work);
- a **record**, which says what happened (a contract awarded, an attempt run, a decision made);
- the **library**, a single file that carries a project's definitions to other projects.

You sit outside all three. You are the source of every grant, and nothing in AAS can act in your name.

Four kinds of **actor** hold authority and are party to contracts: **you, the Sentinel, supervisors and agents.**
Everything else is something they use, or a record of what they did.

## People and the authority

### You
The root of trust. You decide what each project may do, approve what goes beyond it, and judge goals that no check
can prove. Routine work inside a grant (starting it, its plan, judging a goal, ending or renewing a group) needs no
passkey. Authority does: you approve it with a passkey (Touch ID, or a security key), so only you can: not an agent,
not another program on your machine, not AAS itself.

### The Sentinel
The authority on your machine. One Sentinel serves all your projects. It alone awards contracts, issues tokens,
runs supervisors, stops work and keeps the record. It holds a separate signing key for each purpose (contracts,
tokens, the audit log, decisions, the web page, libraries), and those keys never leave it.

On a machine with four or more cores and enough memory it runs as three **nodes**, separate processes that share
the work: one leads, and if it stops, another takes over within seconds and carries on from the record. In
[Standard mode](getting-started.md) it runs in a hidden system account, out of reach of everything in yours.

### Laya
A small language model that runs locally and gives the Sentinel a second opinion: whether a goal was met, whether two
tasks are the same, whether a new group strays from its purpose. Laya can only make AAS more careful. It may send a
decision to you, or shorten what is granted; it never approves anything.

## Your project

### Project
A folder with `aas.yaml` at its root. That file holds the project's name, how autonomous it is (`observe`,
`supervised` or `autonomous`), its permissions (the most any work in it may ever do), the agent it uses, and any
groups of work you have written down. `aas.yaml` is a proposal: nothing it says takes effect until you approve it
with `aas grant`. Projects never nest, and removing one never touches your own files.

### Permissions
What a project's agents may read, write and reach: folders to read, folders to write (never the whole project), and
network hosts. Applying changed permissions is a new grant, approved by you; work that no longer fits stops.

## Doing the work

### Agent
A worker with one task at a time. AAS boxes existing coding agents (Claude Code, Codex and OpenCode, and Cursor with
limits) rather than providing its own. Each run of an agent is an attempt, in its own sandbox.

### Tool
Code an agent can call through AAS, declared in advance with exactly the authority it needs, and fixed by its
content hash: the code you approved is the code that runs. Each call runs in a sandbox of its own and needs a
single-use token for that call.

### Guardrail
A rule about what must never happen, such as a spending limit, carried by a library and attached to what it guards.
Guardrails only ever tighten. One that AAS enforces is called protection; one it can only advise on says so.

### Group of work
A team of tasks with a purpose, goals, a budget and a time limit. A **terminal** group has a deadline and succeeds
only when every goal is met. A **standing** group keeps going under a lease that renews (by itself while its risk is
low, otherwise when you renew it) and never "succeeds". You start a group from `aas.yaml`, or give a goal and let the
agent plan the tasks; either way it starts at once, within the project's grant, with no passkey. The first start in a
project waits for the grant and the model's price, which you approve with your passkey.

### Supervisor
Directs and judges one group. It creates the group's tasks, starts their attempts, passes work from one task to the
next, retries failures within a limit, and assesses the group's goals. A supervisor's goals and limits come from the
contract it was given, never from itself, and it can never end its own group. When it plans with a model, the plan is
a proposal the Sentinel checks, never an action.

### Goal and goal assessment
A goal is what a group is for, stated in a sentence, with an optional check (a program whose success proves it).
Every task's criteria trace to the group's goals. A goal is met only on evidence: its check passing (with Laya not
disagreeing), or your judgement. An agent saying its work is done never counts.

### Task
One unit of work for one agent, in exactly one group, with one attempt running at a time.

### Attempt
One run of an agent at a task, in its own sandbox, with its own channel to the Sentinel and its own relay for model
requests. A failure that is worth retrying (a crash, a timeout) gets a new attempt, after a pause, up to a limit. An
attempt stopped for what it did is never retried by itself. If the Sentinel node running it dies, the task runs again
on the node that takes over.

### Handoff
The recorded passing of work from one task to the next: which files, from which attempt. Nothing passes between
tasks except through a handoff.

## Authority and its paperwork

### Contract
A signed grant from one actor to another: your grant of the project to the Sentinel (the root grant), the
Sentinel's grant of a group to its supervisor, and a supervisor's grant of a task to one attempt. Each one can only
narrow the one above it. Contracts never change: renewing or changing one is a new contract that replaces the old,
checked again against its parent.

### Capability token
What an attempt needs for every action it takes through AAS: issued by the Sentinel for exactly one call, valid for
about a minute, and usable once.

### Revocation
The end of a contract and of everything awarded under it (`aas revoke`). Every running attempt under it stops, on
every node, at once.

### Approval request
Anything that needs your decision: a grant, a price, a library, a tool call at observe, spending past a budget, a goal
to judge, a plan to run in an observe project. `aas feed` lists them. What gives authority you decide on the local web
page, with your passkey over exactly what you were shown. Routine requests (a start you asked for, a plan, a goal's
judgement, ending a group, renewing one with no new tools) you answer with no passkey, from the console or with
`aas answer`; the record says so, and through which channel. A request too long to show you whole is refused rather
than shown cut short.

### Evidence and judgement
What a goal's assessment rests on: a check's result, the record of what an attempt did, your judgement, and Laya's
opinion. A summary can lower a verdict but never raise one to a pass on its own.

### The audit log
The record of everything the Sentinel decided and refused, in order. Each entry includes the hash of the one before
it, and the Sentinel signs checkpoints over the chain, so a change or a gap anywhere shows. `aas audit verify` checks
the whole log; `aas audit export` writes the checkpoints for you to keep elsewhere.

## Sharing

### Library
A project's definitions (its tools and guardrails), kept by the Sentinel as one YAML file, `<name>.library.yaml`,
updated as the project changes and signed every time. To share a release you endorse it with your passkey
in the console (Share library), or with your own SSH key (`aas publish`). Installing someone else's library (`aas install`) shows you everything it asks for and waits for your
approval; a library can carry requests, but never grants, credentials or your project's data. `aas unpack` lays a
library out as files to read and compare.
