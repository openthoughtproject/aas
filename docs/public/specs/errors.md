# Errors, reason codes and exit codes

## Reason codes
Every refusal, failure and unavailable dependency has a stable **reason code** of the form
`<category>.<reason>`. Codes are added, never renamed or reused; removing one is a breaking change.
The list lives in `REASONS` in `packages/core/src/failure.ts`; this table is the category summary.

| Category | Exit code | Meaning |
| --- | --- | --- |
| (success) | 0 | Done |
| `internal` | 1 | A bug or unexpected state. Reveals nothing about where it came from |
| `usage` | 2 | The command or its arguments were wrong |
| `denied` | 3 | The wall refused: no contract, outside authority, flow not allowed, budget, currency mismatch, token, revoked, mode, rate limited, an invalid passkey proof, not approved by you |
| `needs_approval` | 4 | Waiting for a human decision |
| `unavailable` | 5 | A required component is not running: the Sentinel, the sandbox, the decision engine |
| `conflict` | 6 | Stale version, or a live attempt already exists |
| `integrity` | 7 | A hash, signature or audit-chain check failed. Treat as possible tampering |

## Rules
1. **Fail closed.** If AAS cannot decide, it refuses with a reason code; it never proceeds by default.
2. **Unknown failures are `internal.unexpected`** with a fixed message. No stack traces, paths, argument
   values or upstream messages reach the user, the `--json` output or the logs.
3. **`--json` prints exactly one JSON document on stdout** for every outcome:
   `{"ok":true,"data":…}` or `{"ok":false,"error":{"code","category","message","details"}}`. Without
   `--json`, results go to stdout and diagnostics to stderr.
4. **Failure details are redacted** before they leave the process ([logging.md](logging.md)). **Success data
   is printed exactly**, never rewritten: commands must not put secrets into it in the first place.
5. **An unknown reason code fails closed**: it becomes `internal.unexpected` with exit code 1, never an
   undefined category or exit code 0. A reader that closes the pipe early ends the process quietly with
   the exit code already decided, never a stack trace.
6. The Rust helper uses the same exit codes for the categories it can produce; a test compares them.
