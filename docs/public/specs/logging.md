# Logging and redaction

## Two logs, two jobs
- **The audit log** is the record of authority: contracts, tokens issued (by nonce and scope hash, never the
  token), approvals, revocations, judgements. Append-only, hash-chained, with signed checkpoints
  ([audit-log.md](audit-log.md)). It is evidence, not diagnostics.
- **The diagnostic log** helps someone debug a running system: structured JSON lines, one event per
  line, with a reason code where one applies.

## Never logged, in either log
Capability tokens; private keys; credential values (names only); provider API keys; session cookies and
sign-in links; prompts (the audit log stores each model request's SHA-256 and size) and model responses; file contents
from the project (paths and hashes only); environment variables.

## Redaction is defence in depth
The primary rule is that those values are never handed to a logger. `redact()` then:
- replaces the value of any key that looks secret (`token`, `password`, `apiKey`, `authorization`,
  `cookie`, `credential`, `privateKey`, `signature`, `prompt`, `session`, …) with `[redacted]`;
- removes secret-shaped substrings anywhere in strings (bearer tokens, JWTs, AAS tokens, provider and
  GitHub keys, AWS key ids, Slack tokens, PEM private keys), **with no word boundaries**, so a secret
  glued to other text is still caught. Over-redaction of ordinary words is accepted;
- also removes `key=value` and `key: value` secrets (`password=`, `pwd:`, `client_secret=`, `token=`),
  URL user-info (`https://user:pass@host`), `Basic` and `Bearer` credentials, and whole
  `Authorization`, `Cookie` and `X-Api-Key` header values;
- keeps fingerprints, sizes and names of secrets (keys ending in `Sha256`, `Hash`, `Fingerprint`,
  `Bytes`, `Length`, `Count`, `Names`), which the logs are meant to carry; credential *names* are never
  secret (names only, never values);
- never logs binary data (buffers and typed arrays become `[binary N bytes]`), never invokes getters,
  walks only plain objects and arrays (class instances, maps and promises become a placeholder), and
  survives throwing proxies;
- drops stacks from errors; caps depth (8), items (256), string length (4,096, after scanning a slightly
  longer prefix so a secret cut by the limit is still caught) and total values (10,000); expands each
  object once per call, so shared references cannot multiply the output;
- never throws, and fails closed: anything it cannot classify becomes a fixed placeholder.

It is property-tested: a planted secret, anywhere in a random value, never survives.

## Retention
On Linux the diagnostic log goes to the systemd journal, which rotates it by its own settings; on macOS it goes to a
log file that AAS does not rotate. The audit log is kept for the life
of the project and is exported with it.
