# Security

## What AAS protects
Your machine and your data; the authority you granted, and nothing more; the record of what happened; your model
spend; and the libraries people share.

## Against whom
- **Agents**, whether faulty or manipulated by what they read: one that tries to leave its sandbox, exceed its
  contract, forge evidence, or talk its way past a check.
- **Untrusted tools and libraries**: code that differs from what was declared, or a library that tries to carry
  credentials or code it should not.
- **Tampered downloads and dependencies.**
- **Web pages in your browser** that try to reach the local web page.
- **Other programs on your machine** that try to take its ports or read its files.

You are trusted, and so are your operating system and hardware.

## How
- Agents and tools run in an OS sandbox (Landlock and seccomp on Linux, Seatbelt on macOS). Their only way out is a
  channel to the Sentinel, and every action through it needs a single-use token for exactly that call.
- Authority comes from signed contracts that can only narrow what is above them. Anything beyond them waits for your
  decision, made with a passkey over exactly that request, or over exactly the set of requests shown together on one
  page. One passkey serves every project on the machine: one registered or revoked in any project is registered or
  revoked in all of them, and each project records what it approved.
- Routine work inside a grant needs no passkey: a start you asked for, the agent's plan, judging a goal, ending a group,
  renewing one with no new tools. The project's database holds that list and refuses any other decision made without
  a passkey. The record marks each such decision as made with no passkey, and names its channel: the console or the
  command line.
- The Sentinel holds a separate key for each purpose. In Standard mode it runs in its own account, out of reach of
  everything in yours.
- The record is append-only, hash-chained and signed, and checked every time a project starts.
- The local web page answers only on your own machine, to its own name and port. It needs a one-time link from the
  command line, and keeps short sessions.
- Releases are signed. The installer checks every file before it changes anything.

AAS is assessed against OWASP ASVS 5.0.0 Level 2. Every requirement is met, does not apply, or is a documented
exception approved by the project.

## What AAS does not do
- It does not protect against someone who already controls your account (in Basic mode) or your machine.
- It encrypts nothing at rest: it relies on your operating system's file permissions, and in Standard mode on a
  separate account.
- If you lose every passkey, you start each project's state afresh.
- When an agent plans work from a goal, it reads the project, and so whatever the project holds can steer its plan.
  In an observe project you see the plan before it runs; otherwise it runs as planned. Either way each task runs only
  within the grant.
- Through the command line, AAS cannot tell you from another program running in your account. Such a program could do
  routine work: start work written in `aas.yaml` or a goal, judge a goal, end or renew a group, all within the grant
  you approved. It could not approve anything that needs the passkey. A start names its own budget, and no passkey
  checks it; spending past a budget still needs your passkey.
- An older release, genuinely signed, can still be installed on a machine that has never had AAS.

## Reporting a problem
<!-- The security-reporting route is set at launch (launch checklist, Legal). -->
