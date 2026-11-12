# vbb fork maintenance

## Ports and the shared data directory

vbb is a separate app that is installed beside official bb and bb Local. Its default ports are 38986 (server) and 38987 (host daemon), set by `BRAND_PROD_SERVER_PORT` and `BRAND_PROD_HOST_DAEMON_PORT` in `packages/config/src/brand.fork.ts`; `BB_SERVER_PORT`, `BB_HOST_DAEMON_PORT`, and `BB_SERVER_URL` still override them. Official bb and bb Local keep 38886 and 38887. `scripts/vbb-brand.fork.mjs` repeats the server port and the update pause names for the updaters, and `scripts/vbb-brand.fork.test.mjs` checks them against the brand values.

vbb keeps the default data directory `~/.bb`, shared with official bb and bb Local. Two live servers on one database are not a supported upstream setup. vbb's migrations move the shared database ahead of bb and bb Local, so they can refuse to start on it afterward. Before every migrating start vbb backs up the database to `~/.bb/vbb/db-backups/`; the README section "Database backups and restoring official bb" has the restore steps. On the shared `~/.bb`, run one product at a time. vbb and bb Local both hold the admin socket `<data dir>/admin/maintenance.sock`, so the second one refuses to start; vbb checks the socket first, before the database, the backup, the migrations, or any startup sweep, and says "Another server is using this data directory (<data dir>). Quit it first, then start vbb." Official bb has no such socket. A vbb daemon can start beside official bb's daemon because its lock is `vbb-daemon.lock` (`BRAND_DAEMON_LOCK_FILE_NAME`) and not `daemon.lock`, but both daemons then use one host identity (`host-id`, `auth.json`). Each daemon that connects closes the other's session in the shared database (`openSession`), and the replaced session's running threads are interrupted. The lock rename does not change that. Do not run them together on one data directory until the daemons have separate identities or a safe shared-identity design. A separate data directory (`BB_DATA_DIR`) is the way to run them together; the default ports already differ.

## Local desktop packaging

On macOS, `pnpm desktop:local:package` builds an unpacked `vbb Local.app` under `apps/desktop/release/`. The command sets `BB_DESKTOP_LOCAL_BUILD=1`. The app uses bundle ID `dev.vbb.desktop.local`, runtime app ID `dev.vbb.desktop.local`, and product name `vbb Local`. The local builder config uses the stable icon and metadata names, but publishes no update feed. The runtime disables official auto-update and version checks for explicit local builds. Its Electron user data (`vbb Local`) is separate from the stable app; its embedded vbb runtime uses the vbb default ports 38986 (server) and 38987 (host daemon), the normal `~/.bb` data (or `BB_DATA_DIR`), and getbb.app services. The local-build flag is separate from the latest/nightly release channel. This command builds a local app; it does not install or update a running app.

## Local desktop updater

`pnpm desktop:local:update` runs from Terminal or iTerm on Apple Silicon macOS. Its normal mode requires a clean checkout. It finds the public upstream `get-bb/bb` by remote URL, fetches its `main` branch and the public fork's `master` branch, then checks the update before it changes the installed app. In this checkout, `_get-bb` is upstream and `origin` is the fork. Set `BB_LOCAL_UPSTREAM_REMOTE`, `BB_LOCAL_FORK_REMOTE`, or `BB_LOCAL_UPSTREAM_SLUG` to use another remote layout. Set `BB_LOCAL_UPSTREAM_BRANCH` or `BB_LOCAL_FORK_BRANCH` to override either branch. A fork remote whose push URL points at upstream is refused.

The updater recovers a prior desktop update pause, pauses work with a maintenance lease, waits for the paused host cohort to reconnect, and releases the pause after the replacement app is healthy. It builds and smoke-tests `vbb Local.app`, keeps a valid Team ID signature or signs ad hoc, then installs it as `/Applications/vbb Local.app`. The updater quits and relaunches only vbb Local. It never quits, signals, moves, or edits official `bb.app` or `bb Local.app`, or their `bb` links and launchers, and it never writes a `bb` link. The pause is a maintenance lease row in the database. Any server on that database that carries the fork's maintenance code, vbb and a fork-built bb Local, stops admitting new work while the lease is held; official bb does not know the lease and ignores it. The updater uses its own lease prefix `vbb-desktop-update-` and its own state file `admin/vbb-desktop-update-pause.json`, so it never releases or removes another product's pause. A first install works when `/Applications/vbb Local.app` does not exist yet: it installs and starts the app without pausing threads. The updater always refuses to run from inside any bb thread when installation is enabled. Every CLI call it makes runs with an environment built on purpose: it removes the inherited `BB_SERVER_URL`, `BB_HOST_DAEMON_PORT`, and thread variables, ignores an inherited `BB_CLI` inside a thread, sets `BB_SERVER_URL` to vbb's own server (`BB_SERVER_PORT` if you set it), and checks that `/health` reports `product: "vbb"` before it changes any plugin. It updates the lettland plugins that are already installed and have no stored settings, secrets, or schedules, to the commit pinned in `plugins/lettland-seed.fork.json`, and keeps each plugin's enabled state. It never moves a configured plugin. The server seed installs missing ones, and only the server writes `~/.bb/vbb/lettland-seed.json`. It then updates other eligible plugins. If activation fails, it restores the previous app from its Trash backup. A successful release precedes any fork push; that push uses the fetched fork head as a force-with-lease and targets the configured fork branch, which defaults to `master`. The plugin collection setting is separate from the Git upstream slug.

`--check` fetches and reports counts; it does not install. `--current` uses the checkout without fetch or rebase and accepts uncommitted files. With a push enabled, `--current` requires a clean checkout on the configured fork branch and a fork tracking head. Use `--skip-push` for a dirty or different branch. `--skip-install`, `--skip-plugins`, and `--skip-other-plugins` omit their named operations. `--plugins-only` syncs the collection without Git, build, install, or push; it refuses an unfinished desktop update. `--no-pause` quits `vbb Local.app` without the maintenance pause, for when the running app is too unresponsive to seal one; running turns stop instead of being paused and retried. `--recover` resumes the recorded maintenance pause after the app and cohort are healthy. The pause state is in `~/.bb/admin/desktop-update.json` (or the selected `BB_DATA_DIR`). Do not run the updater from inside any bb thread when installation is enabled, because it quits `vbb Local.app`.

## Local VPS deployment

The Linux ARM64 fork uses the `bb-local.service` systemd user service and the normal `~/.bb` data directory. See [the VPS guide](docs/linux-arm64-vps.fork.md) for prerequisites, service installation, updates, status, and recovery. `pnpm vps:local:service-install` installs the user unit. `pnpm vps:local:update` runs the guarded updater. The default server port is now 38986. A VPS install made before this change listens on 38886 and needs `BB_SERVER_PORT=38886` in its environment file (`~/.config/bb-local/environment`), or its reverse proxy, Tailscale Serve configuration, and enrolled machines must be updated to 38986; without that the updater health-checks the wrong port. These commands change the local service or release when invoked; importing their modules does not run them.

## Database migration history

`packages/db/drizzle/` is the only forward migration sequence. `packages/db/drizzle-fork/` retains the five private migrations as immutable history. The migrator validates recognized private history before adoption, preserves its provenance, and converts the four historical `fork_` tables into the public schema. Conflicting duplicate rows fail instead of selecting a winner. Public migrations 0152–0155 remain the canonical continuation.

Generate future migrations with `pnpm --filter @bb/db db:generate`. The compatibility command `pnpm --filter @bb/db db:generate:fork` and `drizzle-fork.config.ts` both use the canonical configuration. Do not generate new migrations into `drizzle-fork` or rewrite either applied history.

The cold archive file registry depends on two hand-written SQLite triggers on `cold_thread_archives`, `cold_thread_archives_after_path_release` and `cold_thread_archives_after_delete`, which Drizzle snapshots do not record. A migration that rebuilds `cold_thread_archives` must recreate both triggers, and a test in `packages/db/test` fails when either is missing after `migrate()`.

## Database backup markers

Two small files record the state of the backup that runs before a migrating start. Code: `packages/db/src/migrate-backup.fork.ts` and `packages/config/src/db-backup-progress.fork.ts`.

- `<data dir>/vbb/db-backups/in-progress.json` (mode 0600) holds `{"rolling": "<backup file name>"}`. The backup step writes it before the migration runs, whenever it keeps a rolling copy, whether it just took that copy or reused one. When the first-ever pinned `bb-pre-vbb-*` copy is taken, no rolling copy is kept and the marker is cleared. `complete()` clears it after the migration succeeds, before it deletes the other rolling copies. It is also cleared at the start of any run that finds no pending migration. A failed migration leaves it in place.
- A rolling copy is reused only when the marker names an existing rolling file. Without a marker, or with a marker that names a missing file, a new copy is taken. The reuse rule therefore covers only a retry after a failed migration, never a copy left by an earlier successful one.
- `<data dir>/vbb/db-backup-progress.json` exists only while a backup runs. Its `phase` is `copying` while the copy is written, and `verifying` while the finished copy is checked and flushed. A file without `phase` reads as `copying`. During `copying`, the launcher and desktop watchers treat the backup as stalled when the `.partial` file does not grow for 60 seconds. During `verifying`, they check only that the writing process (`pid`) is alive, because the `.partial` file stops growing in that phase.

## Database backup rules

- The first backup in a data directory is always the pinned `bb-pre-vbb-<time>.db`, chosen only by the absence of any `bb-pre-vbb-*` file. It does not depend on whether the database already has fork migrations. A database that is already past any state official bb or bb Local accept still gets its pinned copy once. That copy opens in bb Local only if it was taken before vbb migrated the database; the README restore section says so.
- bb Local 0.47.1 matches the legacy work-quiesce row by hash only and deletes it by hash only (`adoptLegacyForkMigration` and `deleteLegacyMigrationRows` in its `start-server.js`). Public migration 0158 (`0158_sudden_goliath`) has that same hash, so each start of bb Local on a vbb-migrated database deletes the 0158 row from `__drizzle_migrations`. When `__bb_fork_migrations` has at least one row, `runForkCompatibleMigrations` only writes that row back. The backup analysis therefore does not count a missing 0158 row as pending in that state, and no backup is taken. A missing 0158 row with an empty `__bb_fork_migrations` still counts, because the migration then runs real statements.
- The backup is written to `<name>.partial`, created empty with mode 0600 before `VACUUM INTO` writes to it, so SQLite's `<name>.partial-journal` also gets 0600. A start removes `.partial`, `.partial-journal`, `.partial-wal`, and `.partial-shm` files left by a dead process, unless `db-backup-progress.json` names a live process. Quitting vbb during a backup cannot stop the copy at once, because `VACUUM INTO` blocks the event loop. The launcher (`MANAGED_PROCESS_TERMINATION_TIMEOUT_MS`, 5 seconds) and the desktop app (`apps/desktop/src/bb-process.ts`, 4 seconds) then send SIGKILL, and the kill leaves only the `.partial` and `.partial-journal` files and a stale `db-backup-progress.json`. The database is untouched, because the backup runs before any migration step.

## Rebase on upstream

Fork changes live in new files so that upstream files keep only small hooks:

The public upstream is `get-bb/bb` on `main`; publish this fork to
`valksor/vbb` on `master`. Local remote names may differ, so use the configured
remote and branch overrides where needed.

- Fork logic goes in a sibling `<name>.fork.<ext>` file. The upstream file keeps
  an import plus one call, registration, or spread.
- Fork tests go in `<name>.fork.test.<ext>` files.
- Fork documentation goes in `<name>.fork.md` files, with one pointer line in
  the upstream document. `CHANGELOG.md` stays equal to upstream; fork entries
  are in `CHANGELOG.fork.md`.

After every rebase on `get-bb/bb` `main` (named `_get-bb` in this checkout):

1. Fetch `_get-bb`, commit the integration result, then run
   `pnpm fork:footprint`. The command counts committed lines that
   differ from the merge-base of `HEAD` and `_get-bb/main`; uncommitted changes
   are not counted. Use `--base <upstream commit>` for an explicit immutable
   get-bb pin. With `--budget <N>`, exit code 1 means the fork exceeds that budget. Exit code 2 means the command could not run because arguments,
   `scripts/fork-copies.json`, or `_get-bb/main` are invalid.
2. Read the copy-drift report printed by that command. It lists upstream commits
   for `plugins/tasks`, `plugins/thread-list`, and `plugins/github` since
   their bases in `scripts/fork-copies.json`. Port required fixes to the
   bb-plugins copies, then update the bases only after those fixes are applied.
3. Preserve public vbb's monotonic wire generation, including protocol 267. An
   unchanged wire contract keeps 267. When a contract changes or an imported
   generation collides, allocate
   `max(previous published vbb generation, imported get-bb generation) + 1`.
   Never mechanically replace public vbb's generation with get-bb plus one or
   downgrade it.
4. The private `lettland/bb` rebase rule uses `vbb/master` and allocates the
   private marker above the public vbb generation, without reusing or lowering a
   published private generation. It does not change public vbb to 268 during
   this migration.
5. Regenerate `pnpm-lock.yaml`,
   `apps/mobile/src/theme/theme.native.ts`, and
   `packages/provider-bridge-protocol/recordings/row-counts.json` instead of
   merging them by hand.
6. Update `FORK_ONLY_PUBLIC_MIGRATIONS` in `packages/db/src/migrate.fork.ts`. It
   lists the public migrations (tag and hash) that the fork carries and
   upstream `get-bb/bb` does not have, 0155–0158 and 0160–0162 today. The backup
   tests and the backup child fixtures use it, and a test checks every entry
   against `packages/db/drizzle/meta/_journal.json`.
   Make the list match the fork-only public migrations that remain after the
   rebase.

After every bb update, run `vbb plugin list` and confirm the built-in
`tasks`, `thread-list`, and `github` plugins remain disabled so their
bb-plugins copies provide `vbb tasks` and `vbb thread-list`.

## Footprint budget

The footprint has no fixed cap. The owner chose to accept the size after the rebrand reached 10195 changed lines in upstream files against an earlier cap of 10000, so `pnpm fork:footprint` is a report, not a gate. Still prefer a `*.fork.*` seam for new fork logic, to keep rebases small. The rebrand to vbb needs upstream lines that cannot move behind a `*.fork.*` seam: JSON, YAML, HTML, and shell files cannot import the brand seam, and every user-visible `bb` command and product string in the CLI, the launcher, the server, and the app takes its name from `brand.fork.ts`. The count was 8589 after the CLI, server, and desktop work. The build step that rewrites the guide templates and skill references keeps those files out of the count. If a rebase puts the footprint above 10000, move fork logic behind a seam before you raise the cap.

## Lettland seed

`plugins/lettland-seed.fork.json` lists the `lettland/bb-plugins` plugins that vbb installs, disabled, and one lettland commit. Before you change that commit or add a plugin:

1. Review the diff between the old and the new pinned commit in `lettland/bb-plugins`. The commit is what vbb users run, and a seeded plugin never pulls other code.
2. Run `node scripts/check-lettland-seed.fork.mjs`. CI runs it on pull requests and on pushes to `master`.

The seed and the local desktop updater never move a configured plugin. A plugin with stored settings, secrets, or schedules stays on its old commit when the pinned commit changes, and vbb logs one line per start naming the new reviewed commit. Keep this rule in both code paths.

The check has a limit. It verifies, at the pinned commit only, that every listed plugin names an MIT-compatible license in its `package.json`, that each listed name equals its manifest id, and that each plugin directory has a `package-lock.json`, because the server runs `npm install` and an unlocked plugin would float its dependencies past the pinned commit. It does not review the code, check that a LICENSE file exists, or look at any other commit, so the review in step 1 is the control.

## Upstream docs

The upstream `docs/*.md` files keep their `bb` command examples, and they are not edited for the rename. On vbb, run `vbb <command>` where they show `bb <command>` or `bb-app <launcher command>`, and use the vbb default ports 38986 and 38987 where they show 38886 and 38887. The same applies to the guide chapters and skills that vbb ships, which the build rewrites.

## Security

vbb security issues are reported through GitHub private vulnerability reporting on `valksor/vbb`. See [SECURITY.fork.md](SECURITY.fork.md). `SECURITY.md` equals upstream except for one pointer line at the top, "For vbb, see SECURITY.fork.md.", because GitHub's security tab reads that file. Keep that line after every rebase.
