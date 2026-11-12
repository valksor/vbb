# vbb fork maintenance

## Local desktop packaging

On macOS, `pnpm desktop:local:package` builds an unpacked `vbb Local.app` under `apps/desktop/release/`. The command sets `BB_DESKTOP_LOCAL_BUILD=1`. The app uses bundle ID `dev.vbb.desktop.local`, runtime app ID `dev.vbb.desktop.local`, and product name `vbb Local`. The local builder config uses the stable icon and metadata names, but publishes no update feed. The runtime disables official auto-update and version checks for explicit local builds. Its Electron user data (`vbb Local`) is separate from the stable app; its embedded vbb runtime still uses the normal `~/.bb` data (or `BB_DATA_DIR`) and getbb.app services. The local-build flag is separate from the latest/nightly release channel. This command builds a local app; it does not install or update a running app.

## Local desktop updater

`pnpm desktop:local:update` runs from Terminal or iTerm on Apple Silicon macOS. Its normal mode requires a clean checkout. It finds the public upstream `get-bb/bb` by remote URL, fetches its `main` branch and the public fork's `master` branch, then checks the update before it changes the installed app. In this checkout, `_get-bb` is upstream and `origin` is the fork. Set `BB_LOCAL_UPSTREAM_REMOTE`, `BB_LOCAL_FORK_REMOTE`, or `BB_LOCAL_UPSTREAM_SLUG` to use another remote layout. Set `BB_LOCAL_UPSTREAM_BRANCH` or `BB_LOCAL_FORK_BRANCH` to override either branch. A fork remote whose push URL points at upstream is refused.

The updater recovers a prior desktop update pause, pauses work with a maintenance lease, waits for the paused host cohort to reconnect, and releases the pause after the replacement app is healthy. It builds and smoke-tests `vbb Local.app`, keeps a valid Team ID signature or signs ad hoc, then installs the app beside the official `bb.app`. It quits official `bb.app` before activation and never relaunches it, because a relaunched official bb would find vbb on its port. The first run also quits `bb Local.app` (`dev.bb.desktop.local`), moves it to the Trash, and removes only a `bb` launcher script or link that points into it; official bb restores `~/.bb/bin/bb` the next time it starts, and the updater never writes a `bb` link. It updates the lettland plugins that are already installed and have no stored settings, secrets, or schedules, to the commit pinned in `plugins/lettland-seed.fork.json`, and keeps each plugin's enabled state. It never moves a configured plugin. The server seed installs missing ones, and only the server writes `~/.bb/vbb/lettland-seed.json`. It then updates other eligible plugins. If activation fails, it restores the previous app from its Trash backup. A successful release precedes any fork push; that push uses the fetched fork head as a force-with-lease and targets the configured fork branch, which defaults to `master`. The plugin collection setting is separate from the Git upstream slug.

`--check` fetches and reports counts; it does not install. `--current` uses the checkout without fetch or rebase and accepts uncommitted files. With a push enabled, `--current` requires a clean checkout on the configured fork branch and a fork tracking head. Use `--skip-push` for a dirty or different branch. `--skip-install`, `--skip-plugins`, and `--skip-other-plugins` omit their named operations. `--plugins-only` syncs the collection without Git, build, install, or push; it refuses an unfinished desktop update. `--no-pause` quits `vbb Local.app` without the maintenance pause, for when the running app is too unresponsive to seal one; running turns stop instead of being paused and retried. `--recover` resumes the recorded maintenance pause after the app and cohort are healthy. The pause state is in `~/.bb/admin/desktop-update.json` (or the selected `BB_DATA_DIR`). Do not run the updater from inside bb when installation is enabled, because it quits `vbb Local.app`.

## Local VPS deployment

The Linux ARM64 fork uses the `bb-local.service` systemd user service and the normal `~/.bb` data directory. See [the VPS guide](docs/linux-arm64-vps.fork.md) for prerequisites, service installation, updates, status, and recovery. `pnpm vps:local:service-install` installs the user unit. `pnpm vps:local:update` runs the guarded updater. These commands change the local service or release when invoked; importing their modules does not run them.

## Database migration history

`packages/db/drizzle/` is the only forward migration sequence. `packages/db/drizzle-fork/` retains the five private migrations as immutable history. The migrator validates recognized private history before adoption, preserves its provenance, and converts the four historical `fork_` tables into the public schema. Conflicting duplicate rows fail instead of selecting a winner. Public migrations 0152–0155 remain the canonical continuation.

Generate future migrations with `pnpm --filter @bb/db db:generate`. The compatibility command `pnpm --filter @bb/db db:generate:fork` and `drizzle-fork.config.ts` both use the canonical configuration. Do not generate new migrations into `drizzle-fork` or rewrite either applied history.

## Database backup markers

Two small files record the state of the backup that runs before a migrating start. Code: `packages/db/src/migrate-backup.fork.ts` and `packages/config/src/db-backup-progress.fork.ts`.

- `<data dir>/vbb/db-backups/in-progress.json` (mode 0600) holds `{"rolling": "<backup file name>"}`. The backup step writes it before the migration runs, whenever it keeps a rolling copy, whether it just took that copy or reused one. When the first-ever pinned `bb-pre-vbb-*` copy is taken, no rolling copy is kept and the marker is cleared. `complete()` clears it after the migration succeeds, before it deletes the other rolling copies. It is also cleared at the start of any run that finds no pending migration. A failed migration leaves it in place.
- A rolling copy is reused only when the marker names an existing rolling file. Without a marker, or with a marker that names a missing file, a new copy is taken. The reuse rule therefore covers only a retry after a failed migration, never a copy left by an earlier successful one.
- `<data dir>/vbb/db-backup-progress.json` exists only while a backup runs. Its `phase` is `copying` while the copy is written, and `verifying` while the finished copy is checked and flushed. A file without `phase` reads as `copying`. During `copying`, the launcher and desktop watchers treat the backup as stalled when the `.partial` file does not grow for 60 seconds. During `verifying`, they check only that the writing process (`pid`) is alive, because the `.partial` file stops growing in that phase.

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
   `pnpm fork:footprint --budget 10000`. The command counts committed lines that
   differ from the merge-base of `HEAD` and `_get-bb/main`; uncommitted changes
   are not counted. Use `--base <upstream commit>` for an explicit immutable
   get-bb pin. Exit code 1 means the fork exceeds the budget, so move fork logic
   behind a seam. Exit code 2 means the command could not run because arguments,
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
   upstream `get-bb/bb` does not have, 0155–0158 today. The database backup
   before a migrating start uses it to decide which copy official bb can still
   open, and a test checks every entry against `packages/db/drizzle/meta/_journal.json`.
   Make the list match the fork-only public migrations that remain after the
   rebase.

After every bb update, run `vbb plugin list` and confirm the built-in
`tasks`, `thread-list`, and `github` plugins remain disabled so their
bb-plugins copies provide `vbb tasks` and `vbb thread-list`.

## Footprint budget

The fixed footprint cap is 10000 changed lines in upstream files (`pnpm fork:footprint --budget 10000`). The rebrand to vbb needs upstream lines that cannot move behind a `*.fork.*` seam: JSON, YAML, HTML, and shell files cannot import the brand seam, and every user-visible `bb` command and product string in the CLI, the launcher, the server, and the app takes its name from `brand.fork.ts`. The count was 8589 after the CLI, server, and desktop work. The build step that rewrites the guide templates and skill references keeps those files out of the count. If a rebase puts the footprint above 10000, move fork logic behind a seam before you raise the cap.

## Lettland seed

`plugins/lettland-seed.fork.json` lists the `lettland/bb-plugins` plugins that vbb installs, disabled, and one lettland commit. Before you change that commit or add a plugin:

1. Review the diff between the old and the new pinned commit in `lettland/bb-plugins`. The commit is what vbb users run, and a seeded plugin never pulls other code.
2. Run `node scripts/check-lettland-seed.fork.mjs`. CI runs it on pull requests and on pushes to `master`.

The seed and the local desktop updater never move a configured plugin. A plugin with stored settings, secrets, or schedules stays on its old commit when the pinned commit changes, and vbb logs one line per start naming the new reviewed commit. Keep this rule in both code paths.

The check has a limit. It verifies, at the pinned commit only, that every listed plugin names an MIT-compatible license in its `package.json`, that each listed name equals its manifest id, and that each plugin directory has a `package-lock.json`, because the server runs `npm install` and an unlocked plugin would float its dependencies past the pinned commit. It does not review the code, check that a LICENSE file exists, or look at any other commit, so the review in step 1 is the control.

## Upstream docs

The upstream `docs/*.md` files keep their `bb` command examples, and they are not edited for the rename. On vbb, run `vbb <command>` where they show `bb <command>` or `bb-app <launcher command>`. The same applies to the guide chapters and skills that vbb ships, which the build rewrites.

## Security

vbb security issues are reported through GitHub private vulnerability reporting on `valksor/vbb`. See [SECURITY.fork.md](SECURITY.fork.md). `SECURITY.md` equals upstream except for one pointer line at the top, "For vbb, see SECURITY.fork.md.", because GitHub's security tab reads that file. Keep that line after every rebase.
