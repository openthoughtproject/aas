# The audit log and its checkpoints

- **Entries**: one per authority event: contracts awarded and revoked, tokens issued (recorded by nonce and scope hash,
  never the token), approvals, judgements, groups, tasks and attempts. Each entry includes the previous entry's hash;
  the entry hash is the fingerprint in domain `audit/entry`.
- **Append-only by construction**: the table has no update or delete path in the code, and a trigger refuses both.
  That is a permission, not a proof, so:
- **Signed checkpoints**: whenever the log has grown, the Sentinel signs `{sequence, headSeq, headHash, entryCount,
  issuedAt}` with its audit key (role `audit.checkpoint`).
- **Anchors outside the database**: the newest checkpoint for each project is kept in the machine log, outside every
  project folder, and `aas audit export` writes the checkpoints to a place you choose.
- **`aas audit verify`** recomputes the chain from the first entry, checks every checkpoint signature, and compares
  against anchors you kept (`--anchors`); any break is `integrity.audit_chain_broken`.
- Entries never contain secrets ([logging.md](logging.md)).
