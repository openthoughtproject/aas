# AAS: what it is and how it works

AAS lets coding agents work on your machine with exactly the authority you give them, and no more. You decide what a
project's agents may read, write and reach; AAS holds them to it, asks you before anything outside it, and keeps a
record you can check. Routine work inside the grant runs without a passkey; authority always needs one.

## The parts
[The parts of AAS](components.md) defines each of these, and the rest, in full.

- **The Sentinel** is a small service on your machine. It holds the keys, the grants you made, and the record. Agents
  never hold any of these.
- **Agents** (Claude Code, Codex, OpenCode, Cursor) run inside an operating-system sandbox, one per attempt. The only
  way out is a channel to the Sentinel.
- **Tools** an agent may call are declared in advance, with the authority each needs; their code is fixed by hash.
- **The command line** (`aas`) and a **local web page** are how you see what is happening and decide.

## Authority
- A project's file, `aas.yaml`, says what its agents may read, write and reach. You grant it once (`aas grant`), and
  approve the grant with your passkey.
- Work happens in **groups** of tasks, each under a signed contract that can only narrow what is above it. A standing
  group renews itself for a while, then asks you.
- Every action an agent takes through a tool needs a **single-use token** for exactly that call, issued by the
  Sentinel and good for about a minute.
- Starting work you asked for, the agent's plan, judging a goal, ending a group and renewing one with no new tools are
  **routine**: you decide them from the command line or the console, with no passkey, and the work stays within the
  grant. The record says each was decided without a passkey, and through which channel. The command line cannot tell
  you from another program in your account, so such a program could do routine work, and nothing more.
- Anything outside a grant becomes a **request** to you (`aas feed`). You decide on the web page, and each decision
  needs your passkey over exactly that request: a grant, a price, a library, a passkey, a tool call at observe, spending
  past a budget, new tools for a group. Nothing else can approve these on your behalf.
- You can **revoke** a contract at any time (`aas revoke`); every attempt under it stops. You can **stop** everything
  at once (`aas stop`).

## The record
Everything the Sentinel decides, and everything it refuses, goes into a hash-chained audit log with signed
checkpoints. `aas audit verify` checks the whole chain; `aas audit export` writes the checkpoints to keep somewhere
your machine cannot change.

## Second opinions
A small local model, Laya, gives a second opinion on some judgements (whether a goal was met, whether two tasks are the
same). It can only make AAS more careful: it may send a decision to you, never approve one.

## Modes
- **Basic:** the Sentinel runs in your own account. The sandbox is the wall between agents and everything else, and
  AAS refuses autonomous work.
- **Standard:** the Sentinel runs in a hidden system account, so nothing in your account (an agent included) can read
  its keys or its record. Installed with `sudo sh install.sh … --standard`.

## Several nodes
On a machine with enough cores the Sentinel runs as several processes. If one stops, another takes over within a few
seconds, and nothing that was recorded is lost.

## What AAS does not do
- It does not defend against you, your operating system or your hardware: it is your machine.
- It does not make an agent's work correct. It bounds what the agent may do, and asks you about the rest.
- It does not send anything off your machine, except model requests to the providers you configure.
