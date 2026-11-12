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

Node callers use `createNodeAdminClient` from `@bb/sdk/node-admin` or `@bb/sdk/node`. The local paths are `<BB_DATA_DIR>/admin/maintenance.sock`, `<BB_DATA_DIR>/admin/capability`, and `<BB_DATA_DIR>/admin/operations/<id>.json`.
