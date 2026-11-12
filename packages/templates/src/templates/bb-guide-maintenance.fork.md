Maintenance commands

Maintenance is a local-only operational surface on `<BB_DATA_DIR>/admin/maintenance.sock`; it is not reachable through the TCP server, BB Connect, or a browser SDK. Protocol `2` identity reports the runtime and connected host daemons used for barrier checks. Keep the capability and operation owner files local with mode `0600`.

  bb maintenance identity                 Verify the local admin protocol
  bb maintenance status                   Show lease, daemon barriers, and work
  bb maintenance acquire --reason <text>  Acquire admission and daemon barriers
    --ttl-ms <30000-1800000>              Default 300000 milliseconds
    --operation-id <id>                   Retry a caller-generated operation
  bb maintenance renew <id>               Renew a draining lease
  bb maintenance seal <id>                Enter fail-closed restart state
    --candidate <identity> --previous <identity>
    --allow-active-work                   Break-glass active-work acceptance
  bb maintenance transition <id> <expected-phase> <phase>
  bb maintenance release <id> --resolution <completed|rolled-back|force-aborted>
  bb maintenance recover <id>             Abort draining, sealing, or rollback-failed

All commands accept `--data-dir <absolute-path>` and `--json`. Acquire writes a restrictive owner file under `<BB_DATA_DIR>/admin/operations/`. `BB_MAINTENANCE_OWNER_SECRET` overrides the generated local owner secret. While a lease is held, direct starts return `work_quiesced`; queued and automatic work is held and replayed on release. Draining expiry reopens admission. CLI recovery force-aborts only draining, sealing, or rollback-failed leases.

Database backups are local files, so these commands work while no server runs and accept `--data-dir` and `--json`:

  bb maintenance db-backups list          Name, size, date, kind, and format; restore copies show as kind rollback
  bb maintenance db-backups prune         Delete rolling backups
    --include-pinned                      Also delete the pinned bb-pre-vbb copy
    --include-rollbacks                   Also delete the db-restore-rollback-* copies
  bb maintenance db-backups restore <name>
                                          Restore a backup into a stopped data directory
  bb maintenance db-backups recover       Undo an interrupted restore
    --force                               Recover when the restoring process identity cannot be checked

Before a migrating start, vbb copies the database. With cold storage on, the copy is a `.bundle` directory holding `bb.db`, the cold history files, and a `manifest.json` with each file's size and sha256; otherwise it is a single `.db` file (format `legacy`). Restore refuses while the server runs, checks the manifest and SQLite `quick_check`, moves the current database and `cold-history/` into `db-restore-rollback-*`, installs the database and cold files together, and puts the previous data back on failure. The rollback directory stays until you remove it (list it, then prune with `--include-rollbacks`) and holds a `restore.json` record. Restoring brings back everything in the backup, including threads you deleted after it was taken; the command warns about this when it moved a previous dataset aside. A `.db` backup restores only the database and moves `cold-history/` aside. A killed restore leaves `restoring.json`. The server, the migrator, the desktop app, and the launcher refuse to start while its process is live, or while the identity of its pid cannot be read (unknown); the message gives the platform command that shows what the pid is (`ps -p N -o command=` or `tasklist /FI "PID eq N"`). `recover` undoes a dead restore, refuses a live one, and refuses an unknown one unless you pass `--force`, which treats it as dead; it prints what it did. Each pinned and rolling bundle holds its own copy of the cold history, so while a rolling bundle exists cold history can use up to three times its size on disk (the data directory, the pinned bundle, the rolling bundle); `prune` removes the rolling bundle, `prune --include-pinned` the pinned one, and a rolling bundle is removed on its own after the next successful migrating start. Once cold storage has moved any history, do not open this data directory with an older vbb build or with bb Local: they do not know migrations 0160-0163, so they show cold threads as having no history, without an error. Restore a pre-activation `.db` backup only with this version or newer.

Cold storage settings

Cold storage moves an archived thread's stored history out of the main database after a retention period. It is a core server setting: turn it on in Settings → Archived threads, or with these commands. Unlike the local-only commands above, they need a running server and use the server address of the CLI.

  bb settings cold-storage [show]         Show the settings, counts, last failure, and file sizes
  bb settings cold-storage set            Change the settings; pass at least one flag
    --enabled <true|false>                Move archived history to cold storage (off by default)
    --move-after <days|never>             Days before history moves (1 to 3650); default 7

Both commands accept `--json`; `show --json` prints the status response. `set` checks its flags before it sends a request. Moving history after the retention period only changes where it is stored: cold history does not expire on its own and opens automatically when read. Deleting a thread, including through a delete-after retention policy, also removes its cold archive file.

An archived thread becomes eligible when it is idle or errored, not pinned, has no pending interaction, queued message or open background task, its spend and attachment backfills are complete, and the later of its archive time and its last history read is older than the retention period. Listings, search, spend queries, pin changes and metadata reads do not reset that clock. Unarchiving cancels eligibility and archiving again starts a new period. The server moves at most three threads per minute, never while a restore runs. A failed move records a fixed category (`insufficient_space`, `io_error`, `database_error`, `unknown`) and retries with a backoff from 5 minutes up to 24 hours; the history stays in the database. After a run that moved history the server runs its bounded incremental vacuum when the database uses incremental auto vacuum. It never converts the vacuum mode and never runs a full VACUUM.

The status response has these fields: `enabled`, `moveAfterDays`, `eligibleCount`, `pendingMoveCount` (eligible and not waiting for a retry), `coldThreadCount`, `lastFailure` (`threadId`, `category`, `attempts`), `nextRetryAt`, `movedBytes` and `restoredBytes` (logical bytes, summed over all threads), `returnedBytes` (bytes the database file shrank after moves), `autoVacuumMode`, and `storage` with the separate sizes of the database, its WAL, the database free pages, live cold archive files, and obsolete archive files waiting for deletion. When `autoVacuumMode` is `none`, moving history frees reusable pages but does not shrink the file; shrinking needs a VACUUM of the stopped database after a checked backup. The SDK area is `experimental_coldStorage` with `status()`, `settings()` and `updateSettings()`.

Node callers use `createNodeAdminClient` from `@bb/sdk/node-admin` or `@bb/sdk/node`. The local paths are `<BB_DATA_DIR>/admin/maintenance.sock`, `<BB_DATA_DIR>/admin/capability`, and `<BB_DATA_DIR>/admin/operations/<id>.json`.
