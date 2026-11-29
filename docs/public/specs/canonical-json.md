# Canonical JSON and fingerprints

## Strict parsing (before anything is canonicalised)
Every document AAS signs or stores is parsed by its own strict parser, not `JSON.parse` (which silently keeps the
last of duplicate keys). It rejects:
- duplicate keys (unknown fields are then rejected by each object's own schema check);
- numbers outside the grammar `-?(0|[1-9][0-9]*)` in signed objects: **no fraction, no exponent, no
  `-0`, and |n| < 2^53**;
- lone surrogates, a byte-order mark, and unescaped control characters in strings;
- documents over **1 MiB**, nesting deeper than **64**, strings over **65,536 UTF-16 code units**, or objects with more
  than **4,096** members.

## Canonical form
- **RFC 8785 (JSON Canonicalization Scheme)**: UTF-8, object keys sorted by UTF-16 code units, no
  insignificant whitespace.
- **No Unicode normalisation.** Strings are compared and hashed as exact code points. (Paths have their
  own canonical form, [constraints.md](constraints.md).)
- Large integers and every money amount are decimal strings (`"1250000"`). **Floating-point values never
  appear in signed objects**: probabilities are stored as integer parts per million.
- Timestamps: RFC 3339, UTC, `Z`, millisecond precision (`2026-10-13T18:20:00.000Z`).
- Identifiers: lowercase random UUIDs (v4). Hashes: lowercase hex.
- Absent and `null` differ: an absent optional field is omitted, never written as `null`.

## Domain separation
```
message = UTF8("aas/v1/" + domain + "\n") || JCS(value)
```
The domain comes from the verifier's call site ([signatures.md](signatures.md)), from this fixed list,
versioned with the release:

`manifest/<kind>` · `record/<kind>` · `contract/award` · `contract/ack` · `contract/countersign` ·
`token` · `approval/decision` · `approval/presence` · `audit/entry` · `audit/checkpoint` ·
`library/integrity` · `library/endorsement` · `ui/listener-challenge` · `release/keyset` ·
`release/manifest` · `key/announce`

Domain separation prevents type confusion (a signature for one kind of object verifying as another).
Replay of the same object in a different context is prevented by what the object binds: tokens bind their project,
contract, attempt, tool and call, approvals bind the request hash, contracts bind the parent and the attempt, and
every record has an id.

## Fingerprints
SHA-256 of the message, lowercase hex. A fingerprint names an object version; it is never used as a key
or a secret.

## Test requirements
RFC 8785 vectors; property tests (canonicalising twice is a no-op; input key order and whitespace never
change the output; any value change changes the fingerprint); every strict-parse rejection above;
cross-domain verification failure for every pair of domains.
