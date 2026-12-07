# AAS

**A self-hosted governance plane for AI agents.**

AAS lets coding agents work on your machine with exactly the authority you give them, and no more.

You decide what a project's agents may read, write and reach. AAS runs each agent in an operating-system sandbox,
holds it to that grant, asks you before anything outside it, and keeps a signed record of everything it allowed and
refused. It runs entirely on your machine: nothing is sent anywhere except the model requests to the provider you
choose.

> **Status:** AAS is not released yet. The code is complete enough to run real agents end to end, and it is being
> prepared for its first release. Until then there is no published installer.

## Contents
- [Why AAS](#why-aas)
- [How it works](#how-it-works)
- [What you need](#what-you-need)
- [Install](#install)
- [Connect your agents](#connect-your-agents)
- [Your first project](#your-first-project)
- [Starting work](#starting-work)
- [Everyday commands](#everyday-commands)
- [Basic and Standard mode](#basic-and-standard-mode)
- [Security](#security)
- [Documentation](#documentation)
- [Building from source](#building-from-source)
- [Licence](#licence)

## Why AAS
Coding agents are useful because they act: they edit files, run commands and call services. Most of them run with
everything your account can do. A mistake, or text in a repository that talks an agent into something, can reach
your keys, your other projects or the network.

AAS puts a boundary around that. An agent gets the folders, hosts and tools you granted, for as long as you granted
them, and every step outside that comes to you for a decision. Routine work inside the grant needs no passkey: you
start it, judge it and stop it from the command line or the console. Anything that gives authority, such as the grant
itself, needs your passkey (Touch ID, or a security key), so nothing else on the machine can approve it for you.

## How it works

```
   you ── aas (command line) ──┐   routine work
   you ── web page (passkey) ──┤   routine work; authority with the passkey
                               ▼
                         ┌───────────┐   signed contracts, tokens, the record
                         │ Sentinel  │   (keys never leave it)
                         └─────┬─────┘
                one channel    │    the model relay (holds the provider key)
                per attempt    │
                         ┌─────▼─────┐
                         │  sandbox  │   Landlock and seccomp on Linux,
                         │  agent    │   Seatbelt on macOS
                         └───────────┘
```

- **The Sentinel** is a small service on your machine. It holds the keys, the grants you made and the record. Agents
  never hold any of these. On machines with enough cores it runs as several processes: if one stops, another takes
  over within seconds and the work carries on.
- **Agents** (Claude Code, Codex and OpenCode; Cursor with limits) each run in a sandbox, one per attempt. Their only
  way out is a channel to the Sentinel and a relay for their model requests, which adds the provider key so the agent
  never sees it.
- **Grants** come from `aas.yaml`. You approve the project's grant once; work then runs under signed contracts, each
  of which can only narrow the one above it.
- **Tools** an agent calls through AAS are declared in advance and fixed by hash. Each call needs a single-use token
  for exactly that call.
- **The record** is an append-only, hash-chained audit log with signed checkpoints, checked every time a project
  starts. `aas audit verify` checks the whole chain.
- **Laya**, a small local model, gives a second opinion on some judgements, such as whether a goal was met. It can
  only make AAS more careful: it may send a decision to you, never approve one.

The [overview](docs/public/overview.md) explains how these fit together, and [the parts of
AAS](docs/public/components.md) defines each one.

## What you need
- macOS or Linux (AAS has no sandbox for Windows).
- An agent: Claude Code, Codex or OpenCode installed in a folder of its own.
- An API key for that agent's model provider.
- A passkey: Touch ID on a Mac, or a FIDO2 security key.

AAS ships its own copy of Node.js; you do not need to install one.

## Install
One command installs everything: AAS, its own copy of Node.js, the sandbox helper and Laya. Pick a mode (see
[Basic and Standard mode](#basic-and-standard-mode)).

**Basic mode**, in your own account (no administrator password needed):

```bash
curl -fsSL https://github.com/openthoughtproject/aas/releases/latest/download/install.sh | sh
```

**Standard mode**, the Sentinel in its own hidden system account (asks for your administrator password):

```bash
curl -fsSL https://github.com/openthoughtproject/aas/releases/latest/download/install.sh | sudo sh -s -- --standard
```

When it finishes, AAS opens in your browser to finish setting up there, in three steps: connect your agents with
their API keys, choose a project's folder, and register your passkey. Nothing else is needed in the terminal. If the
page does not open (on a machine without a desktop, say), run `aas open` and follow the link it prints. In Standard
mode, sign out of your computer and back in once: your account joins the `aas` group then, and AAS can run agents as
you.

The installer downloads the release for your machine and checks the release key's signature and every file before it
changes anything. It refuses a download that is altered, incomplete, unsigned, built for another machine, or older
than what you have installed. It prints the fingerprint of the release key it trusts, which should be
`00a2361a82c0192519b3d77ae3263304b6c2c4a92c6770c06df78628117b4b5f`. It starts the Sentinel (at login in Basic mode,
as a system service in Standard mode) and links `aas` into `~/.local/bin` (`/usr/local/bin` in Standard mode). On
macOS you will see a notice that `aas-sentinel` can run in the background: that is the Sentinel.

To remove AAS, in Basic mode:

```bash
curl -fsSL https://github.com/openthoughtproject/aas/releases/latest/download/install.sh | sh -s -- --uninstall
```

or in Standard mode:

```bash
curl -fsSL https://github.com/openthoughtproject/aas/releases/latest/download/install.sh | sudo sh -s -- --standard --uninstall
```

Your projects and their records are left in place.

<details>
<summary>Other ways to install</summary>

- **Without piping to a shell:** download `install.sh`, `SHA256SUMS`, `SHA256SUMS.sig`, the archive for your machine
  and `aas-laya-round1.tar` from the [latest release](https://github.com/openthoughtproject/aas/releases/latest) into
  one folder, read `install.sh` if you like, then run `sh install.sh` there (`sudo sh install.sh --standard` for
  Standard mode).
- **Options**, after `sh -s --` in the one-line command: `--no-laya` leaves Laya out (1.7 GB); `--no-service` leaves
  the Sentinel for you to start (Basic mode).

</details>

## Connect your agents
AAS does not bring its own coding agent: it boxes the ones you already use. Each needs an API key from its provider,
which AAS keeps with the Sentinel's keys and adds to the agent's requests as they leave the sandbox, so the agent
itself never sees it.

| Agent | Get it | Its key |
| --- | --- | --- |
| Claude Code | [claude.com/claude-code](https://claude.com/claude-code) | an Anthropic API key, from [console.anthropic.com](https://console.anthropic.com) |
| Codex | [github.com/openai/codex](https://github.com/openai/codex) | an OpenAI API key, from [platform.openai.com](https://platform.openai.com/api-keys) |
| OpenCode | [opencode.ai](https://opencode.ai) | a key for any OpenAI-compatible provider |
| Cursor (with limits) | [cursor.com/cli](https://cursor.com/cli) | a Cursor API key, from your Cursor dashboard |

**The easy way.** Install Claude Code or Codex as usual, then open setup in the console (it opens by itself after
installing; later, **Finish setup** or **Machine and settings**, or `aas open`). It finds each agent where it is
installed; paste its key and choose **Connect**. The key goes to the Sentinel and is never shown again.

**From the terminal**, `aas setup` does the same: it finds each agent on your PATH and asks for its key, with nothing
shown as you type.

**By hand**, for an agent installed somewhere else, OpenCode, Cursor, or to replace a key: give the agent's
executable, its provider, and the model new projects should use, with the key on standard input (here from the
clipboard on a Mac, so it never appears on screen or in your shell history):

```bash
pbpaste | aas agent claude-code --binary "$(command -v claude)" --url https://api.anthropic.com/v1 --model claude-sonnet-5-5
pbpaste | aas agent codex --binary "$(command -v codex)" --url https://api.openai.com/v1 --model gpt-5.6-sol
pbpaste | aas agent opencode --binary "$(command -v opencode)" --url https://<your provider>/v1 --model <model>
pbpaste | aas agent cursor --binary "$(command -v cursor-agent)" --url https://api2.cursor.sh
```

On Linux, use `xclip -o -selection clipboard`, or `< key.txt` and then delete the file. Running the command again
replaces the key. A project's agent and model are in its `aas.yaml` (`agent: { name: codex, model: gpt-5.6-sol }`);
change them there.

## Your first project
In the console's setup, choose **Add a project** and pick the folder in the folder browser. Or, in the project's
folder:

```bash
cd ~/work/novel
aas init
```

Either writes `aas.yaml`, naming the project after its folder and the agent you connected. On a machine with no
passkey yet, setup (or `aas init`) gives you a link to register one (Touch ID, or a security key): one passkey serves
every project on the machine. The starter permissions let agents read the project, write its `src` folder, and reach no network; edit
them before your first start if they are not what you want.

## Starting work
Describe a group of work in `aas.yaml`, or give AAS a goal.

**A group written in `aas.yaml`** has a purpose, a time limit, a budget, goals and tasks:

```yaml
agent: { name: claude-code, model: claude-sonnet-5-5 }
groups:
  - id: tests
    purpose: Give the parser tests
    completion: terminal
    hours: 2
    budget: "5.00 USD"
    goals:
      - id: covered
        statement: The parser has tests and they pass
        check: { program: /usr/bin/make, args: [test] }
    tasks:
      - id: write
        purpose: Write tests for every public function in src/parser
        criteria: [covered]
```

```bash
aas start tests
```

**A goal**, as a sentence, lets the agent plan the work. It reads the project first, changing nothing, and proposes
the tasks, which then run. In an observe project you see the plan first, and answer it with `aas answer`:

```bash
aas start "Add tests for the parser" --hours 2 --budget "5.00 USD"
```

A start needs no passkey: the work starts at once, within the project's grant, and you can stop it at any time. The
first start in a project waits for the project's grant (its permissions) and the model's price, which you approve
together, on one page with one Touch ID. The price comes from the list each release carries, dated; check it against
your provider's. Spend is counted at the price you approve, and a model without one is not used: `aas price <model>
--input "…" --output "…"` approves one the list does not have. Each task runs in turn as a boxed agent. A goal with a
`check` is proven by running it; a goal without one is yours to judge (`aas judge` lists them, with Laya's opinion,
and `aas judge <request> met` or `unmet` judges one).

**What needs your passkey.** Routine work does not: a start you asked for, the agent's plan, judging a goal, ending a
group, and renewing a group with no new tools. Authority does: the project's grant, a model's price, installing a
library, adding or revoking a passkey, enrolling a signing key, loosening a guardrail, a tool call at observe,
spending past a budget, a grant Laya flagged, renewing a group with new tools, and any start you did not ask for. The
record says when a decision was made without a passkey, and through which channel: the console or the command line.
The command line cannot tell you from another program running in your account, so such a program could do routine
work through it, within the grant you approved, but nothing that needs the passkey.

## Everyday commands

| To | Run |
| --- | --- |
| See what is waiting for you | `aas feed`, or `aas open` for the web page |
| Approve what needs your passkey | `aas approve` (everything), or `aas approve <request>` (the start of an id is enough) |
| Answer routine work, with no passkey | `aas answer <request> yes` or `no` (an observe project's plan, say) |
| End or renew a group | `aas end <group>`, `aas renew <group>` (adding tools with `--tools` needs your passkey) |
| Set up the machine's agents | Setup in the console (`aas open`), `aas setup`, or `aas agent <name> --binary <path> --url <provider>` |
| Approve a model's price | `aas price <model> --input "…" --output "…"` |
| See the goals waiting for your judgement, and judge one | `aas judge`, `aas judge <request> met` or `unmet` |
| See what is running | `aas status` |
| Stop everything now | `aas stop` (then `aas resume`) |
| Revoke a contract and everything under it | `aas revoke <contract> --reason "…"` |
| Check the record | `aas audit verify` |
| Keep the record's checkpoints somewhere safe | `aas audit export --out <file>` |
| Add or revoke a passkey | `aas add-passkey`, `aas revoke-passkey <id>` |
| End web sessions | `aas sign-out` |
| Move, restart or remove a project | `aas init` in its new folder; `aas init --afresh`; `aas remove --yes` |
| Read a library as files | `aas unpack <file> --out <folder>`, `aas pack <folder> --out <file>` |
| Replace the Sentinel's keys | `aas rotate-keys --yes` |
| Check the installation | `aas doctor` |

Every command takes `--json` for scripts. `aas help` lists them all.

## Basic and Standard mode
- **Basic** runs the Sentinel in your own account. The sandbox is the wall between agents and everything else.
  Autonomous work (work that runs without asking you) is refused in this mode.
- **Standard** runs the Sentinel in a hidden system account, so nothing in your account, an agent included, can read
  its keys or its record. Choose it when agents work without asking you, or when you want the record kept out of
  your own account's reach. See [Install](#install) for both commands.

## Security
AAS defends against agents that are faulty or manipulated, against tools and libraries that are not what they claim
to be, against tampered downloads, against web pages trying to reach its local page, and against other programs on
your machine. It trusts you, your operating system and your hardware.

It is assessed against OWASP ASVS 5.0.0 Level 2: every requirement is met, does not apply, or is a documented
exception. It does not encrypt data at rest, and it cannot protect you from someone who already controls your
account or your machine. The [security page](docs/public/security.md) covers what AAS protects, how, and its limits.

**Reporting a vulnerability:** use GitHub's private vulnerability reporting on this repository. Please do not open a
public issue.

## Documentation

| Document | What it covers |
| --- | --- |
| [Overview](docs/public/overview.md) | What AAS is and how its parts fit together |
| [The parts of AAS](docs/public/components.md) | Every part named and explained: the Sentinel, supervisors, groups, tasks, contracts, tokens and the rest |
| [Getting started](docs/public/getting-started.md) | Installing, a first project, everyday use |
| [Security](docs/public/security.md) | What AAS protects, against whom, how, and what it does not do |
| [Canonical JSON](docs/public/specs/canonical-json.md) | How AAS parses, canonicalises and fingerprints what it signs |
| [Signatures](docs/public/specs/signatures.md) | Its keys, signing roles and verification rules |
| [The audit log](docs/public/specs/audit-log.md) | The hash chain, checkpoints and how they are checked |
| [Errors](docs/public/specs/errors.md) | Reason codes and exit codes |
| [Logging](docs/public/specs/logging.md) | What is logged, what never is, and how redaction works |
| [Constraints](docs/public/specs/constraints.md) | How authority is narrowed and combined |
| [Money](docs/public/specs/money.md) | Budgets and how spend is counted |
| [Migrations](docs/public/specs/migrations.md) | How the databases are versioned |
| [Development](docs/development.md) | Building, testing and making releases |

## Building from source
You need Node.js 22.13 or later (or 24), pnpm 11.25 and Rust 1.98.1.

```bash
pnpm install        # installs the pinned dependencies, running no install scripts
pnpm check          # build, typecheck, lint, then every test with the coverage gates
pnpm rust:check     # the Linux sandbox helper: format, clippy, tests and cargo deny
```

The [development guide](docs/development.md) covers the Linux test machine, the real-agent tests and building a
release.

```
packages/core       the contract wall, signatures, canonical JSON, errors and redaction
packages/store      the databases: contracts, the audit log, approvals, groups
packages/sandbox    launching a process in the sandbox
packages/sentinel   the Sentinel: gateway, tokens, approvals page, supervisors, cluster nodes
packages/harness    boxed agents and the model relay
packages/decisions  Laya, the local second opinion
packages/library    aas.yaml, libraries and their installs
packages/service    the running service, the agent host and work
packages/cli        the aas command line
crates/             the Linux sandbox helper (Rust)
packaging/          the installer
docs/               the documents listed above
test/               end-to-end and release tests
```

## Licence
AAS is licensed under the Apache License 2.0 ([LICENSE](LICENSE)). Copyright Notoris Technologies Limited
([NOTICE](NOTICE)). Each release also carries the notices of everything it ships.
