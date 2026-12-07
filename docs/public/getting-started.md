# Getting started

## Install
```bash
curl -fsSL https://github.com/openthoughtproject/aas/releases/latest/download/install.sh | sh
```

This installs AAS with its own Node.js, the sandbox helper and Laya, and starts the Sentinel at login. The installer
checks the release key's signature and every file before it changes anything, and prints the key's fingerprint, which
should be `00a2361a82c0192519b3d77ae3263304b6c2c4a92c6770c06df78628117b4b5f`. It links `aas` into `~/.local/bin` and
says if that folder is not on your PATH. On macOS, a notice says `aas-sentinel` can run in the background: that is the
Sentinel. Pass options after `sh -s --` (`--no-laya`, `--no-service`, or `--standard` with `sudo sh`).

## Set the machine up
When the installer finishes, AAS opens in your browser on its setup, in three steps:

1. **Connect an agent.** Setup finds Claude Code and Codex where they are installed; paste each one's API key. Keys
   are kept with the Sentinel's keys, out of every sandbox's reach, and never shown again.
2. **Add a project.** Choose the folder in the folder browser. AAS writes `aas.yaml` there with starter permissions:
   read the project, write `src`, no network.
3. **Register your passkey.** Once for the machine. It is asked for only for authority: a project's permissions, a
   model's price, installing a library, going over a budget, adding or removing a passkey.

If the page does not open, run `aas open`. In Standard mode, sign out and back in once so AAS can run agents as you.
From the terminal, `aas setup` connects agents and `aas init`, in a project's folder, makes a project; an agent
installed somewhere unusual is set up with `aas agent <name> --binary <path> --url <provider>`, its key on standard
input.

## Start work
Write a group of work in `aas.yaml` (its purpose, hours, budget, goals and tasks) and run `aas start <group>`, or give
a goal as a sentence:

```bash
aas start "Add tests for the parser"   # the agent plans, reading only, then works through its plan
```

Routine work needs no passkey. A start runs at once, within the project's grant, and `aas stop` or the console stops
it. The first start in a project waits for the project's grant and the model's price, from the dated list each release
carries: `aas start` prints one link for them, and you approve them together with one Touch ID. A model the list does
not have needs `aas price <model> --input "…" --output "…"` first. In an observe project the agent's plan is put to
you before it runs; answer it with `aas answer <request> yes` or `no`.

Goals with no check of their own are yours to judge: `aas judge` lists them, with Laya's second opinion, and
`aas judge <request> met` or `unmet` judges one. Ending a group (`aas end <group>`) and renewing one (`aas renew
<group>`) need no passkey either.

What gives authority still needs your passkey: the grant, a price, a library, a passkey, a signing key, a looser
guardrail, a tool call at observe, spending past a budget, and tools added to a group. `aas approve` with no request
decides everything that waits for it on one page. The record notes every decision made without a passkey, and whether
it came from the console or the command line. The command line cannot tell you from another program in your account:
such a program could do routine work through it, within your grant, and nothing more.

## Day to day
| To | Run |
| --- | --- |
| See what is waiting for you | `aas feed`, or `aas open` for the console |
| Approve what needs your passkey | `aas approve <request>` |
| Answer routine work, with no passkey | `aas answer <request> yes` or `no` |
| See the goals waiting for your judgement, and judge one | `aas judge`, `aas judge <request> met` or `unmet` |
| End or renew a group | `aas end <group>`, `aas renew <group>` |
| See what is running | `aas status` |
| Stop everything now | `aas stop` (then `aas resume`) |
| Revoke a contract | `aas revoke <contract> --reason "…"` |
| Check the record | `aas audit verify` |
| Add or revoke a passkey | `aas add-passkey`, `aas revoke-passkey <id>` |
| End web sessions | `aas sign-out` |
| Check the installation | `aas doctor` |
| Read a library as files, and pack it back | `aas unpack <file> --out <folder>`, `aas pack <folder> --out <file>` |
| Serve a project from where you moved it | `aas init` in its new folder |
| Start a project afresh | `aas init --afresh` (in Basic mode, move its `.aas` away first) |
| Stop serving a project for good | `aas remove --yes` |

Every command takes `--json` for scripts; `aas help` lists them all.

## Uninstall
```bash
sh install.sh --uninstall
```

The project state and the record are left in place.
