# Development

## Requirements
Node.js 22 (22.13 or later) or 24, pnpm 11.25, Rust 1.98.1 (pinned by `rust-toolchain.toml`),
`cargo-deny` 0.20.2 and `cargo-llvm-cov` 0.9.1.

## Commands
| Command | What it does |
| --- | --- |
| `pnpm install` | Installs the pinned dependencies without running any install scripts |
| `pnpm check` | Build, typecheck, lint, then all tests with the coverage gates |
| `pnpm rust:check` | Format check, clippy, tests and `cargo deny` for the helper |
| `pnpm rust:coverage` | The helper's tests with the 90% coverage floor |
| `pnpm release <version> <folder>` | Builds a signed release for this machine (below) |

## The console
The machine console is the web app in `packages/console` (React, Tailwind CSS and shadcn/ui, built by Vite); its
design system is in [console-design.md](console-design.md). `pnpm --filter @aas/console dev` serves it with fixture
data and no Sentinel; `http://127.0.0.1:5173/__mock?mode=fresh` walks through setup on a machine not yet set up.
`pnpm build` builds it with everything else, and the Sentinel serves what it built. Its pure logic is tested in
`packages/console/test`; the rest in Chrome by `test/e2e/machine-console-browser.test.ts`.

## Releases
`pnpm release 0.1.0 release/` builds the helper and the packages, then writes four files into `release/`:
- `aas-0.1.0-<os>-<arch>.tar.gz`, which holds:
  - Node exactly as the Node.js project signed it, pinned in `scripts/release.mjs`;
  - the sandbox helper;
  - the built packages;
  - only the third-party files listed in `SHIP`;
  - a `MANIFEST` of checksums.
- `install.sh`
- `SHA256SUMS`
- `SHA256SUMS.sig`

The same inputs give the same bytes. A release must be built with the pinned Node, and AAS's version
(`packages/core/src/version.ts`, which both programs report) must match.

A release is signed with the release passkey, made once at the key ceremony and kept in the maintainer's iCloud
Keychain: build with `--key packaging/release-passkey` (its `.anchor` is written into `install.sh`), then sign with
`node scripts/release-passkey.mjs sign packaging/release-passkey release/`, which opens a page on this machine and asks
for Touch ID. A development build signs with an SSH key instead (`--key <ssh key> --development`), and its
`install.sh` carries that key's public half.

`sh install.sh <archive> SHA256SUMS SHA256SUMS.sig [--prefix <folder>]` installs into `~/.local/aas` by
default. It refuses, before changing anything:
- an unsigned or altered checksum list;
- an archive that does not match its checksum;
- an archive for another machine;
- an older version than the one installed;
- an archive holding links or paths outside itself.

`pnpm release 0.1.0 release/ --laya <round-1 folder>` also writes the offline Laya bundle,
`aas-laya-round1.tar`, into the signed checksum list. Each of its five files is checked against the hashes
pinned in `@aas/decisions` as it is written. `--laya aas-laya-round1.tar` on the installer, with or without the
archive, verifies it the same way. It then unpacks it into the machine-wide models folder:
`~/Library/Application Support/aas/models/round1` on macOS, or `~/.local/share/aas/models/round1` on Linux. A
running login service is restarted to open it.

`--service` also runs the Sentinel as a login service for you. It is started at once and at every login, and
restarted by each install:
- on macOS, a LaunchAgent (`org.openthoughtproject.aas.sentinel`) logging to `~/Library/Logs/aas-sentinel.log`;
- on Linux, a systemd user unit (`aas-sentinel.service`) with `NoNewPrivileges`, `UMask=0077` and seccomp
  restrictions, logging to the journal.

`aas-sentinel` serves every project on the machine: `aas init` registers a project with it, and each
project's sockets live under `p/<n>/` in the state folder.

It is a service with several nodes (Phase 9): three on 4 or more cores, two on 2 or 3, one below; `--nodes <n>` or
`AAS_NODES` asks for fewer. The service starts the machine's Laya process (`laya.sock`) and each node
(`aas-sentinel --node`), and starts any that end or stop answering again; `service.sock` says what runs. Every node
serves every project; the leader alone serves `host.sock` and each project's `control.sock`, and another node takes
over within a lease period when it goes.

`sudo sh install.sh … --standard` sets up Standard mode on Linux (docs/standard-mode-design.md):
- the hidden account `_aas` and the `aas` group, with you in it;
- the programs in root-owned `/opt/aas`, and the Sentinel's state in `/var/lib/aas`, which only `_aas` can read;
- the root-owned mode record in `/etc/aas/mode`;
- the Sentinel as a hardened system service, and the agent host as a user service that starts at your next login.

On macOS, `--standard` does the same with `dscl` and launchd under `/Library/Application Support/AAS`.
Prove it yourself with `scripts/standard-check-mac.sh`: it asks for your admin password once and uninstalls at
the end (`--keep` leaves Standard mode installed).

`scripts/standard-check.sh` proves Standard mode in the Linux VM with root. It installs, uses and uninstalls it,
and fails unless your account is refused the keys, the machine database and the project databases.

`--uninstall` stops and removes the service, then removes only what the installer made. The state folder, the models folder and each project's
`.aas` folder are left as they are.

## Linux
The sandbox and isolation suites must run on real Linux. On the development Mac that is a dedicated
OrbStack machine, `aas-linux` (Ubuntu 26.04), used for nothing else. It has its own Node, pnpm and Rust,
and its own copy of the working tree (built natively, never sharing `node_modules` with macOS):

```bash
scripts/linux-check.sh
```

## The real-agent tests
`test/e2e/agents.test.ts` boxes real agents, each with a scripted model behind the relay speaking its API,
and checks that each finishes a task at `observe` through a governed tool a human approved with a passkey,
and that its own shell cannot get out. Each runs only when its variable names the agent's executable:
`AAS_OPENCODE` (the spike's install, docs/spikes/opencode.md), `AAS_CLAUDE_CODE`, `AAS_CODEX`.
`test/e2e/cursor.test.ts` boxes Cursor's CLI with its real model (no script can stand in for Cursor's
protocol); it needs `AAS_CURSOR` and `AAS_CURSOR_KEY_FILE`, a file holding a Cursor API key, and calls
Cursor on that account. `scripts/linux-check.sh` sets every variable for the agents the VM has installed.
CI skips them.

```bash
AAS_OPENCODE=../aas-spike/opencode/node_modules/opencode-darwin-arm64/bin/opencode AAS_CLAUDE_CODE=$(realpath ~/.local/bin/claude) AAS_CODEX=$(realpath $(command -v codex)) pnpm vitest run test/e2e/agents.test.ts
```

## Private fixtures
Suites that use the evaluation cases read them from `AAS_PRIVATE_FIXTURES`, a folder kept outside this repository;
without it they are skipped.

## The public repository
Development happens in the private `aas-dev` repository. The public `openthoughtproject/aas` holds each release as
one commit, made with `scripts/export-public.sh <new folder>`: every tracked file except the CI workflow and the
private documents (the public ones, the notices and this guide are kept). Check the folder with `pnpm install
--frozen-lockfile` and `pnpm check` before it is committed there.
