# Schema migrations and versioning

AAS keeps two kinds of SQLite database: one machine database (leader lease, nodes, the projects it serves and the
machine log) and one per project (`.aas/state.db`, or the Sentinel's own folder in Standard mode). Each is versioned
on its own. The driver is Node's built-in `node:sqlite`.

1. **Forward-only, numbered migrations**, applied in order, each in one transaction. There are no down migrations:
   going back is restoring the backup taken before migrating.
2. **Every migration's SHA-256 is recorded** in `schema_migrations` when applied. A database whose recorded hashes
   differ from the shipped migrations is refused (`integrity.hash_mismatch`), and so is one whose tables, indexes or
   triggers were changed outside AAS.
3. **Refuse the future.** A version of AAS refuses a database newer than it knows (`conflict.version_mismatch`).
4. **Back up before migrating**, when asked to, with `VACUUM INTO` to a new file, then `PRAGMA integrity_check` on
   the copy before the migration starts.
5. **Constraints are part of the schema**: every invariant that data can hold is a database constraint or trigger.
6. Migrations are tested from an empty database to the current one, and a migration that fails leaves the database
   exactly as it was.
