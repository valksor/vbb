# CLI Deployment

The local CLI deployment supports Linux and macOS on x64 and arm64. It is headless: installation, updates, inspection, and recovery do not use Electron or desktop APIs. Use Node 22.19 or newer in the Node 22 release line and the exact pnpm version in the root `packageManager`. The service installer pins the Node executable used to run it. Rerun the installer after replacing that Node installation.

Linux requires a systemd user manager, `util-linux` for `/usr/bin/flock`, `procps` for `pgrep`, `iproute2` for `ss`, `git`, and `file`. The existing systemd service and its write policy remain unchanged. The Linux integration checks below require a Linux host.

macOS requires the Xcode Command Line Tools and the system `launchctl`, `lockf`, and `lsof` commands. The installer writes `~/Library/LaunchAgents/app.vbb.local-cli.plist`. It records the service environment in `~/.config/bb-local/environment` and copies those values into the launchd configuration. Rerun service installation after changing that environment file. The service starts when bootstrap activates the first complete release. The user agent runs in the logged-in user's GUI session.

Reinstallation replaces the plist without restarting a registered job. The next guarded updater restart applies the new configuration. Changing the data directory requires stopping the old service and using the inactive bootstrap path. The macOS plist is private because it contains service environment values.

On macOS, inspect the service with `launchctl print gui/$(id -u)/app.vbb.local-cli`. The service logs are `~/.local/state/bb-local/stdout.log` and `~/.local/state/bb-local/stderr.log`. Linux uses the systemctl and journalctl commands shown below.

Linux builds use a transient systemd sandbox. macOS builds run directly from the candidate checkout with normal user permissions and an explicit toolchain and cache environment. macOS builds can access the user's files and services. Only build source and dependencies that you trust. Guarded maintenance, atomic activation, release verification, rollback, and recovery apply on both platforms.

The old `vps:local:*` commands, script imports, release ownership markers, and recorded operation formats remain compatible. Existing data and release paths do not move.

The canonical paths are:

- BB data: `~/.bb`, or the absolute `--data-dir` value
- releases: `~/.local/share/bb-local/releases/<commit>`
- active release: `~/.local/share/bb-local/current`
- updater state: `~/.local/state/bb-local`
- service environment: `~/.config/bb-local/environment`
- maintenance socket: `<BB_DATA_DIR>/admin/maintenance.sock`

Install the user service, then create and start the first release through the inactive-only bootstrap path:

```sh
pnpm cli:local:service-install -- --data-dir "$HOME/.bb"
pnpm cli:local:update -- --bootstrap
```

On Linux, inspect it with `systemctl --user status bb-local.service` and `journalctl --user -u bb-local.service -n 200 --no-pager`.

On Linux, the installer reports `sudo loginctl enable-linger <user>` when lingering is disabled. That optional remediation needs administrator access and allows the user service to run without an active login session.

The server listens on port 38986 by default (host daemon 38987). A service installed before this default changed listens on 38886: add `BB_SERVER_PORT=38886` to `~/.config/bb-local/environment`, or update its reverse proxy, Tailscale Serve configuration, and enrolled machines to 38986. The updater uses `BB_SERVER_PORT` from the invoking environment, then the installed service environment, and then 38986.

The service binds the server to `127.0.0.1`. Do not publish it directly. Use BB Connect or a private Tailscale Serve endpoint for remote access.

On Linux, the service uses `ProtectSystem=full` to keep system directories read-only, while intentionally leaving the user's home directory writable. Server-launched host daemons and coding providers can therefore edit normal checkouts such as `~/projects/app`; the commit-addressed runtime releases remain explicitly read-only.

On Linux, verify the systemd mount policy against a temporary home-directory checkout with:

```sh
BB_CLI_SYSTEMD_INTEGRATION=1 node --test --test-concurrency=1 --test-name-pattern='systemd service policy' scripts/install-local-cli-service.fork.test.mjs
BB_CLI_SYSTEMD_INTEGRATION=1 node --test --test-concurrency=1 --test-name-pattern='build sandbox enters' scripts/update-local-cli.fork.test.mjs
```

## Updates

```sh
pnpm cli:local:update -- --check
pnpm cli:local:update
```

The updater holds `~/.local/state/bb-local/update.lock`, fetches and rebases the clean fork, fetches dependencies, and builds a detached commit-addressed candidate. It marks the release read-only, acquires maintenance, establishes daemon barriers, rechecks all reported activity, seals admission fail-closed, switches `current` atomically, restarts and verifies, then synchronizes the `lettland/bb-plugins` Git collection before reopening admission. The plugin set is the same one the desktop updater installs: every entry in the collection's `.bb/plugins.json`, fetched during validation so the sealed window performs no network reads, and installed collection plugins the manifest no longer lists are removed with their settings, secrets, and schedules. Plugin sources are snapshotted first; a partial synchronization restores every previous source, removes plugins it newly installed, and reinstalls plugins it pruned before the server release is rolled back and verified. Pruning precedes the guarded fork push, and push is the last mutation.

Flags:

- `--check`: fetch and report divergence without rebase, build, maintenance, service, plugin, prune, or push mutations.
- `--stage-only`: build and verify a read-only release without maintenance, activation, service, plugin, prune, or push mutations.
- `--skip-plugins`: activate without synchronizing the private plugin collection.
- `--skip-other-plugins`: skip the third-party plugin update pass (see below) while still synchronizing the plugin collection. Allowed with `--plugins-only`.
- `--skip-push`: keep the successful local activation without updating the fork remote. Without this flag, the checked-out branch must match `BB_LOCAL_FORK_BRANCH` (default `master`).
- `--allow-active-work`: break-glass acceptance of every reported active thread, terminal, provisioning, agent, workflow, goal, command, hook, provider installation, clone, plugin call/worker, and future descriptor-classified start. The updater enumerates the exact nonzero categories and requires the displayed phrase from an interactive SSH terminal. Without that exact confirmation it releases draining maintenance and exits `5`. New work remains blocked throughout restart.
- `--plugins-only`: synchronize only the `lettland/bb-plugins` collection against the running release, with no fetch, rebase, build, activation, restart, or push. It cannot be combined with `--check`, `--stage-only`, `--bootstrap`, `--recover`, `--status`, `--skip-plugins`, `--skip-push`, or `--allow-active-work` (`--skip-other-plugins` is allowed); `--data-dir` is honored, and every `bb` CLI call runs with `BB_DATA_DIR` set to the resolved directory. `BB_CLI`, when set, must be an absolute executable and replaces the active release's CLI. The sync runs live with admission open, without a maintenance window, like installing or removing a plugin from the UI: an `update` is in place, but a source-repository change (reinstall) or a manifest removal (prune) can fail in-flight calls to that plugin, and a prune drops its settings, secrets, and schedules. Use it for routine refreshes; a full update still synchronizes plugins inside the sealed window. After the collection sync it also updates every other installed plugin that has a compatible update (see below). No operation record is written, so `--status` and `--recover` do not apply, and it checks for a held maintenance lease before starting (a pause that begins mid-sync is not blocked). It still takes the update lock, so it cannot overlap a full update.
- `--bootstrap`: activate the first maintenance-capable release only while the old service, BB processes, and listener are inactive. On macOS, unload the installed job with `launchctl bootout gui/$(id -u)/app.vbb.local-cli` before bootstrap. A registered job can still be waiting to start even when it has no PID.
- `--data-dir <absolute-path>`: select the canonical data directory. If the service installer already recorded another directory, the updater refuses to proceed; rerun `cli:local:service-install` with the new value so the service configuration stays aligned.
- `--status [operation-id]`: print a durable operation record; omission selects the latest operation.
- `--recover <operation-id>`: use the restrictive owner file to restore and verify a retained operation before releasing maintenance.

Third-party plugins: after the collection sync, `--plugins-only` and a full update also apply compatible updates to the other installed plugins. The updater reads `vbb plugin outdated --json` and runs `vbb plugin update --yes <id>` for each plugin that reports `update-available` and is not part of the collection, so third-party full-trust plugin code is updated automatically. This pass is the very last step: for a full update it runs after the operation record reaches `complete` and the fork push is done, so it holds no maintenance window, cannot roll back a release, and cannot leave the record in an unfinished phase for `--recover`. For `--plugins-only` it runs live, after a successful collection sync. Every failure in the pass (the outdated read, an individual update, or the final re-check) is a warning and leaves the exit code unchanged, so it never maps to exit `9`; builtin, path, and exact-pinned plugins are skipped. Update calls time out after ten minutes and the outdated read after two; a timed-out update warns that the server-side update may still finish. Plugin CLI calls, including those inside the sealed window, run with `BB_DATA_DIR` set to the resolved data directory. `--skip-other-plugins` skips only this pass and keeps the collection sync; `--skip-plugins`, `--bootstrap`, and `--stage-only` also do not run it.

Operation JSON and JSONL records are stored in `~/.local/state/bb-local/updates/` with mode `0600`. Exit codes are `0` success, `2` usage, validation, or build failure, `3` unsupported host or bootstrap required, `4` lock/lease contention, `5` active-work refusal, `6` socket or barrier failure, `7` candidate failure with verified rollback, `8` rollback failure with maintenance retained, `9` release, recovery, pruning, or plugin-synchronization failure, and `10` fork-push failure after successful local activation. With `--plugins-only`, `2` means `BB_CLI` is not an absolute executable, `3` means there is no valid active release or its CLI is missing or not executable (run a full update or `--bootstrap` first), `4` means the update lock or a maintenance lease is held, `6` means the installed CLI service is not reachable through its maintenance socket, `8` means a failed sync could not restore the previous plugin sources, and `9` means a sync or manifest failure whose sources were restored. Re-running `--plugins-only` is the recovery step for `8` and `9`.

## Maintenance CLI

The administrative API exists only on `<BB_DATA_DIR>/admin/maintenance.sock`. The containing directory is mode `0700`; the socket, 256-bit capability, and operation owner files are mode `0600`. It is not mounted on the TCP application. Loopback forwarding headers, Tailscale Serve, and other TCP proxies cannot reach it.

```sh
vbb maintenance identity --json
vbb maintenance status --json
vbb maintenance acquire --reason "operator maintenance" --ttl-ms 300000 --json
vbb maintenance renew <operation-id> --ttl-ms 300000 --json
vbb maintenance seal <operation-id> --candidate <commit> --previous <commit> --json
vbb maintenance transition <operation-id> sealed activating --json
vbb maintenance release <operation-id> --resolution completed --json
vbb maintenance recover <operation-id> --json
```

Acquire creates `<BB_DATA_DIR>/admin/operations/<operation-id>.json`; an unknown-response retry with `--operation-id` reuses it. The CLI recovery command force-aborts only draining, sealing, or rollback-failed leases. Sealed activation phases require updater-owned rollback through `cli:local:update -- --recover`. Never copy the capability or owner file into proxy configuration, shell history, logs, or chat. Never release or recover an operation owned by a running updater.

Draining TTL defaults to 300000 ms, with a 30000 ms minimum and 1800000 ms maximum. An abandoned draining lease expires open. `sealing`, `sealed`, activation, and rollback are fail-closed and do not expire open. New direct starts receive `work_quiesced` with `retryable: true`. Queued and automatic work (scheduled and idle queued messages, provider retries, parent and child notices, host-connected and thread-ready wakes) is held without burning its retry budget and is dispatched again when the lease is released; it is not failed.

The minimum maintenance protocol is `2`; its authenticated identity includes the canonical runtime release path and connected host-daemon IDs used by bootstrap, activation, and normal rollback verification. If the identity probe says the running release predates maintenance, stop the service and use the inactive-only `--bootstrap` path; do not treat an arbitrary socket error as permission to bootstrap. A rollback or interrupted recovery from that bootstrap path can restore a legacy previous release that has no protocol-v2 admin socket. That legacy-only path verifies the exact recorded `current` target, the service process working directory, and public health without requiring the unavailable admin identity.

## Recovery

Inspect first:

```sh
operation_id=<operation-id>
state_root="$HOME/.local/state/bb-local"
release_root="$HOME/.local/share/bb-local"
sed -n '1,240p' "$state_root/updates/$operation_id.json"
readlink "$release_root/current"
find "$release_root/releases" -mindepth 1 -maxdepth 1 -type d -print
vbb maintenance status --json
```

On Linux, inspect logs with `journalctl --user -u bb-local.service -n 200 --no-pager`. On macOS, inspect the launchd logs listed above.

| Condition                | Action                                                                                                                                                                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admin socket unavailable | Verify `BB_DATA_DIR` in `~/.config/bb-local/environment`, inspect the service logs, and restart only after confirming the recorded `current` target.                                                                                  |
| Candidate dead           | Run `pnpm cli:local:update -- --recover "$operation_id"`; it restores the recorded previous target, restarts, verifies the exact target, process release, and public health, then resolves maintenance when protocol v2 is available. |
| Updater interrupted      | Inspect the operation phase and `current`, then rerun `--recover`; do not manually delete the lease or owner file.                                                                                                                    |
| Rollback failed          | Repair the recorded previous release first, atomically restore it, restart and verify, then run owned recovery. Maintenance intentionally remains sealed until verification succeeds.                                                 |

The updater performs the atomic symlink replacement. For manual disaster recovery, create a temporary symlink beside `current` and rename it over `current`; never recursively delete a path named by the operation record. After restart, require the exact recorded target from `readlink`, the service process working directory to match it, and a healthy public listener. For a protocol-v2 release, also require successful `vbb maintenance identity` and `vbb maintenance status` probes before resolving retained maintenance; those probes do not exist when restoring the legacy release recorded by a bootstrap operation.
