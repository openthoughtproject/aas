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
```bash
aas setup
```

It finds Claude Code and Codex and asks for each one's API key, with nothing shown as you type. Keys are kept with the
Sentinel's keys, out of every sandbox's reach. An agent installed somewhere else is set up with
`aas agent <name> --binary <path> --url <provider>`, its key on standard input.

## Start a project
```bash
cd ~/work/novel
aas init
```

`aas init` writes `aas.yaml`, named after the folder, with the agent `aas setup` set up and the model it uses. On a
machine with no passkey yet it prints a link to register one, once for every project. Edit `aas.yaml` first if the
starter permissions (read the project, write `src`, no network) are not what you want.

## Start work
Write a group of work in `aas.yaml` (its purpose, hours, budget, goals and tasks) and run `aas start <group>`, or give
a goal as a sentence:

```bash
aas start "Add tests for the parser"   # the agent plans, reading only; you approve its plan before it runs
```

`aas start` prints one link. The first start in a project also asks for the project's grant and the model's price,
from the dated list each release carries: all on one page, approved with one Touch ID. Later starts need only their
own approval. A model the list does not have needs `aas price <model> --input "…" --output "…"` first.

`aas approve` with no request decides everything waiting in the project on one page. Goals with no check of their own
are yours to judge (`aas judge` lists them, with Laya's second opinion).

## Day to day
| To | Run |
| --- | --- |
| See what is waiting for you | `aas feed`, or `aas open` for the console |
| Decide a request | `aas approve <request>` |
| See the goals waiting for your judgement | `aas judge` |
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
