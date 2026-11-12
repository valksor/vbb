# vbb

> **vbb is an unofficial fork of [bb](https://github.com/get-bb/bb).** It is not affiliated with or endorsed by the bb project or its authors. vbb follows bb's `main` and adds its own features. bb's MIT license and copyright notice apply unchanged, and vbb's own changes are released under the same MIT license; see [LICENSE](LICENSE).

vbb is an agentic IDE built from bb's source with a few additions of its own: plugins can be installed disabled, and a set of reviewed plugins from [`lettland/bb-plugins`](https://github.com/lettland/bb-plugins) comes with it. It is a separate app that is installed beside official bb and bb Local. It has its own `vbb` command, npm package, desktop app, ports, update state, and database backups, and it does not replace, stop, move, or remove an official bb or bb Local install.

The sections below are about vbb. The section from [`# bb`](#bb) down is bb's own README, unchanged, and its commands are for official bb.

- [Install](#install-vbb)
- [Running beside official bb and bb Local](#running-beside-official-bb-and-bb-local)
- [Lettland plugins](#lettland-plugins)
- [Hosted services](#hosted-services)
- [Security](#reporting-security-issues)
- [Uninstall](#uninstall-vbb)

## Install vbb

- Start vbb without installing it: `npx @valksor/vbb@latest`.
- Install the command: `npm i -g @valksor/vbb`. `vbb` with no arguments starts the app, and `vbb help` lists every command, including the app commands `start`, `stop`, `config`, `env`, `client`, and `host-daemon`.
- Or download the desktop app from the [vbb releases](https://github.com/valksor/vbb/releases/tag/desktop-latest).

The npm name `vbb` belongs to someone else. Use `@valksor/vbb`.

### Unsigned builds

macOS desktop builds are published only once they are signed. Linux and Windows builds are unsigned until signing certificates exist. Unsigned desktop builds, and every Linux AppImage, do not update themselves: the app shows a link to download the new version instead.

## Running beside official bb and bb Local

vbb is a separate app. Official bb and bb Local stay installed; vbb never quits, signals, moves, or edits them, or their links and launchers.

vbb listens on its own ports: **38986** for the server and **38987** for the host daemon. Official bb and bb Local keep 38886 and 38887. `BB_SERVER_PORT`, `BB_HOST_DAEMON_PORT`, and `BB_SERVER_URL` still override these defaults. When `BB_SERVER_URL` is unset, `vbb` builds the server address from `BB_SERVER_PORT`.

By default vbb uses the same data directory, `~/.bb`, as official bb and bb Local, so all of them open one database. **Two live servers on one database are not a supported upstream setup.** vbb's migrations move the shared database ahead of bb and bb Local, so they can refuse to start on it afterward. Read [Database backups and restoring official bb](#database-backups-and-restoring-official-bb) before the first start.

**On a shared `~/.bb`, run one product at a time.**

- vbb and bb Local: the second one to start refuses. Both hold the admin socket `~/.bb/admin/maintenance.sock`, and vbb stops before it touches the database with "Another server is using this data directory (<data dir>). Quit it first, then start vbb."
- Official bb: it has no such socket, so vbb can start beside it, but do not. Both host daemons then use one host identity (`~/.bb/host-id` and `~/.bb/auth.json`). Each daemon that connects replaces the other's session in the shared database, and the replaced session's running threads are interrupted. Quit one before you start the other.

**A separate data directory and its own ports are the way to run them together.** vbb then shares no database, host identity, admin socket, or lock files with the other two:

```sh
BB_DATA_DIR="$HOME/.vbb" vbb start
```

Set `BB_DATA_DIR` in every shell, service, and launcher that should reach that vbb, for example when you run `vbb stop` or `vbb client …`.

`vbb status` warns when the server does not report vbb, and `vbb updates app apply` refuses such a server. Every other `vbb` command, for example `vbb thread spawn` or `vbb plugin install`, acts on whatever server answers on the configured address. Outside a thread that is vbb on port 38986 unless you set `BB_SERVER_URL` or `BB_SERVER_PORT`.

Inside a bb or bb Local thread, `bb` is that product's command line and an inherited `BB_SERVER_URL` points at its server, so `vbb` commands there act on that product, not on vbb. Run `vbb` from a terminal outside those threads, or set `BB_SERVER_URL` to vbb's address.

vbb refuses to start while another server or host daemon that vbb did not start holds its own ports, 38986 and 38987.

On one computer:

- Inside a vbb thread, `bb` is vbb's own command line. Outside a thread, `bb` is official bb. Machines that you enroll in a vbb server get `vbb` at `~/.local/bin/vbb`. If one computer is both an enrolled machine and a local vbb install, whichever writes `~/.local/bin/vbb` first wins, so use that machine's `~/.bb-machines/<host>/npm/bin/vbb` to run vbb there. Official bb's machine command can also run a vbb machine's command line.

A machine enrolled before this rebrand has a machine service that vbb did not write. The installer refuses it and prints the commands that remove it. Run those commands, then run the install command again.

### Database backups and restoring official bb

vbb's database migrations move a shared database ahead of official bb and bb Local. The fork carries public-sequence migrations 0155–0158 and its own `drizzle-fork` track that upstream bb does not have, so official bb or bb Local may then refuse to start on it.

Before every start that has migrations to apply, vbb copies the whole database to `~/.bb/vbb/db-backups/`. If the backup fails, vbb does not migrate. The first backup vbb takes in a data directory is kept as `bb-pre-vbb-<time>.db` and is never replaced. vbb decides "first" only by whether a `bb-pre-vbb-*` file exists. Other backups are named `bb-<time>-<last migration>.db` and are replaced on the next migrating upgrade. When cold storage holds archived history, a single database file is not a complete backup, so the copy is a directory with the suffix `.bundle` instead of `.db`. It holds the database, the cold history files, and a manifest, and `vbb maintenance db-backups restore <name>` restores the database and the cold files together. The copy keeps the same names otherwise. A start whose only pending change is the missing work-quiesce ledger row (migration 0158, which bb Local deletes when it starts on a vbb-migrated database) takes no backup, because vbb only writes that one row back.

To return a shared database to official bb:

1. List the backups: `vbb maintenance db-backups list`.
2. Quit vbb, official bb, and bb Local.
3. Copy `~/.bb/vbb/db-backups/bb-pre-vbb-<time>.db` over `~/.bb/bb.db`.
4. Delete `~/.bb/bb.db-wal` and `~/.bb/bb.db-shm`.
5. Start official bb or bb Local.

A `.bundle` copy restores with `vbb maintenance db-backups restore <name>` while no server runs. The command checks the bundle first, keeps the current database and cold history in a `db-restore-rollback-*` directory inside the data directory, and prints its path. When it moved a previous dataset aside, it also warns that threads you deleted after the backup was taken come back. A `.db` copy restores the same way, which also moves the current cold history aside. If a restore is killed, vbb refuses to start until it is recovered: the server undoes a dead restore by itself on the next start, and `vbb maintenance db-backups recover` does it on request. When vbb cannot read the identity of the restoring process, it refuses and tells you how to check the pid; run `vbb maintenance db-backups recover --force` once you know no restore runs. A copy that vbb took before cold storage was in use does not contain cold history files. Cold storage is off until you turn it on in Settings → Archived threads or with `vbb settings cold-storage set --enabled true`.

Anything written after that backup is lost. The `bb-pre-vbb-*` copy opens in official bb or bb Local only if vbb took it before vbb migrated that database. A database that was already past the state those apps accept when the pinned copy was taken (for example one that vbb migrated before this rule, or one that bb Local had migrated beyond official bb) still gets its pinned copy once, and that copy does not open there. If no `bb-pre-vbb-*` file exists, vbb has not needed a backup in this data directory since the last `vbb maintenance db-backups prune --include-pinned`, so there is nothing to restore from vbb.

Backups cost disk and start time. Up to three copies of the database exist while a backup runs, and the first start of an upgrade that migrates can take minutes on a large database. Backups hold everything in the database, including threads you later deleted. The `bb-pre-vbb-*` copy is kept until you delete it, so it can hold threads you deleted long after it was taken. `vbb server delete-old-copy` also deletes `vbb/db-backups/` and the `db-restore-rollback-*` and `db-restore-staging-*` directories that restores keep on the old computer. Delete backups you no longer need: `vbb maintenance db-backups prune` removes the rolling copies, `vbb maintenance db-backups prune --include-pinned` also removes the `bb-pre-vbb-*` copy, and `vbb maintenance db-backups prune --include-rollbacks` also removes the `db-restore-rollback-*` copies that restores keep.

### Plugin commands

The app launcher takes `start`, `stop`, `config`, `env`, `client`, and `host-daemon` first. A plugin may declare one of these as its command name, but its command then runs as `vbb plugin run <id>`, not as `vbb <name>`.

## Lettland plugins

vbb installs the plugins listed in `plugins/lettland-seed.fork.json` from [`lettland/bb-plugins`](https://github.com/lettland/bb-plugins), each one disabled, in the background after startup.

- Each release pins one reviewed lettland commit. Plugins are updated only by vbb releases, never from the lettland branch, and a plugin added to lettland later reaches you only through a vbb release that adds it.
- A plugin whose settings, secrets, or schedules you have set stays on its older commit; vbb logs one line per start naming the new reviewed commit. The local desktop updater does not move such a plugin either, and it skips a plugin that is not running.
- Enable a plugin when you want it. A plugin you remove is not installed again. A lettland plugin that you removed under bb Local before vbb existed comes back once, disabled.
- The plugins that vbb installs are ordinary installed plugins, so official bb shows them too when it shares the same data directory, and enabling one there runs it under bb.
- A plugin that could not be installed is logged at start and listed in `~/.bb/vbb/lettland-seed.json`.
- Some seeded plugins, such as `typesafe` and `wakatime`, may send data to their own services once you enable them. Read a plugin's description before you enable it.

## Hosted services

Accounts, Connect tunnels, and the plugin and skill marketplaces are run by the bb project at getbb.app, not by vbb. When you sign in or use Connect, your account data and the traffic you tunnel go to those services. Read the [getbb.app privacy policy](https://getbb.app/privacy) first. It is the only policy link that getbb.app publishes; there is no terms page.

Telemetry is off in vbb. It ships without an analytics key, so the Settings option "Share anonymous usage data" is hidden.

## Reporting security issues

Report vulnerabilities in vbb through GitHub private vulnerability reporting on [valksor/vbb](https://github.com/valksor/vbb/security/advisories/new). See [SECURITY.fork.md](SECURITY.fork.md). Report issues in official bb to the bb project, as [SECURITY.md](SECURITY.md) says.

## Uninstall vbb

Do not follow getbb.app/uninstall. It removes official bb.

**Choose first.** If official bb should keep using this data directory, restore the pinned backup before you delete anything. Use the steps in [Database backups and restoring official bb](#database-backups-and-restoring-official-bb). Deleting `vbb/db-backups/` removes the only copy that official bb can open. Do these steps in order:

1. On each enrolled machine, stop and remove the machine service with its installer. The vbb server serves the installer at `<vbb server URL>/install.sh`. Download it, then run it with `--uninstall`:
   `curl --fail-with-body -sSL <vbb server URL>/install.sh -o install-machine.sh`
   `sh install-machine.sh --uninstall --host-id <host id>`
   The host ID is `hostId` in `~/.bb-machines/<host>/auth.json`. The installer finds the machine by that ID among `~/.bb-machines/*/` and reads the server address from its `config.json`. Add `--server-url <vbb server URL>` to require that server, and `--data-dir ~/.bb-machines/<host>` when several installs share one host ID. If no install matches, the installer exits without an error and removes nothing, so check that the service is gone. On Windows, run `node "%USERPROFILE%\.bb-machines\<server>\install-machine-windows.mjs" --uninstall --host-id <host id>`. Then remove `~/.local/bin/vbb` and `~/.bb-machines/<host>/`.
2. If you ran `vbb server install-machine-service` on this computer, remove that service. On macOS: `launchctl bootout gui/$(id -u) '<service file>' && rm '<service file>'`. On Linux: `systemctl --user disable --now <service file name> && rm '<service file>'`. The command printed the service file path when it ran.
3. If you want the database backups gone, run `vbb maintenance db-backups prune --include-pinned`.
4. To remove seeded lettland plugins, run `vbb plugin remove <id>` for each one now. They are ordinary plugins and stay installed in the data directory otherwise, even after vbb is removed.
5. Quit vbb.
6. Remove the npm package: `npm rm -g @valksor/vbb`.
7. Remove the app: `vbb Local.app` or `vbb.app`.
8. Remove the `vbb` command links: `~/.local/bin/vbb`, `<data dir>/bin/vbb`, and `vbb` in `/opt/homebrew/bin` or `/usr/local/bin` if present.
9. Remove the desktop app data. On macOS: `~/Library/Application Support/vbb`, `~/Library/Application Support/vbb Nightly`, and `~/Library/Application Support/vbb Local`. On Linux: `~/.config/vbb`, `~/.config/vbb Nightly`, and `~/.config/vbb Local`. On Windows: `%APPDATA%\vbb`, `%APPDATA%\vbb Nightly`, and `%APPDATA%\vbb Local`.
10. Remove vbb's files in the data directory (`~/.bb`, or your `BB_DATA_DIR`): `vbb-versions/`, `vbb-*update*.json`, `vbb-runtime.json`, `vbb-daemon.lock`, `vbb-daemon.lock.lock`, and `admin/vbb-desktop-update-pause.json`. Then remove everything inside `vbb/` except `vbb/db-backups/`. Keep `vbb/db-backups/` so official bb can still be restored. Remove the whole `vbb/` directory only if you deleted the backups in step 3 and no longer need them.

Your threads, projects, and settings stay in `bb.db` and the rest of the data directory. Official bb can open that database only if you restored the pinned backup first or no vbb migration ran on it. See "Database backups and restoring official bb".

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://github.com/user-attachments/assets/e40bda56-54a4-47f8-a417-6bbadf2e5b40">
    <source media="(prefers-color-scheme: light)" srcset="https://github.com/user-attachments/assets/4d9d02fb-c179-449b-a38a-041955143232">
    <img alt="bb" src="https://github.com/user-attachments/assets/4d9d02fb-c179-449b-a38a-041955143232" width="128">
  </picture>
</p>

# bb

See [fork additions](./README.fork.md) and the [fork changelog](./CHANGELOG.fork.md).

[![npm version](https://img.shields.io/npm/v/bb-app.svg)](https://www.npmjs.com/package/bb-app)
[![Join Discord](https://img.shields.io/badge/Discord-Join%20server-5865F2?logo=discord&logoColor=white)](https://discord.gg/kvBU6tJhcJ)

bb is an agentic IDE that builds itself. It can control, customize, and automate
itself, laying the groundwork for your own software factory.

Every surface — the desktop app, web app, CLI, and HTTP API — is a first-class
way to drive bb. Work runs in threads you can follow live, steer at any point,
or hand off to another agent.

> [!NOTE]
> bb is in active development. Core architecture is stable, but workflows
> and surfaces are still evolving.

<p align="center">
  <img alt="bb desktop app showing a code review thread, dispatch panel, and task board" src="assets/app-screenshot.png" width="800">
</p>

## Use bb

### Download the desktop app

The recommended way to start using bb is the desktop app:

**[Download the latest desktop app](https://github.com/get-bb/bb/releases/tag/desktop-latest)**

The desktop app supports macOS on Apple Silicon (arm64). The Linux x64 AppImage
and the Windows x64 installer are alpha: expect problems, and please report
them. Intel Mac users should run bb with `npx` instead. Native Windows needs
[Git for Windows](https://git-scm.com/download/win), which bb uses for Git and
for environment setup scripts. You can also run bb inside
[WSL2 (Windows Subsystem for Linux)](https://learn.microsoft.com/windows/wsl/install):
install WSL2 first, then run the `npx` command below from your WSL2 (Linux)
shell.

Early adopters can install
**[bb Nightly](https://github.com/get-bb/bb/releases/tag/desktop-nightly)**
alongside the stable desktop app. It has a separate application identity,
yellow icon, and auto-update feed.

### Or run it anywhere with npx

```bash
npx bb-app@latest
```

Then open `http://localhost:38886`.

To control bb from outside bb with the `bb` CLI, open **Settings → General →
Command line** and choose **Install**. See
[The bb Command On PATH](./docs/configuration.md#the-bb-command-on-path).

To run the newest automated build instead:

```bash
npx bb-app@nightly
```

npm 12 and later block dependency install scripts by default. bb needs those
scripts to build its native add-ons. If your npm version is 12 or later, allow
the scripts for the install:

```bash
npx --allow-scripts=better-sqlite3,node-pty,@parcel/watcher bb-app@latest
```

Or set the policy once for all global installs:

```bash
npm config set allow-scripts=better-sqlite3,node-pty,@parcel/watcher --location=user
```

bb uses the provider CLI you already have authenticated.

For install requirements, provider setup, configuration, and package-focused
docs, start with
[`packages/bb-app`](./packages/bb-app/README.md).

### Telemetry

Production runs (the desktop app, `npx bb-app`, and `pnpm start` checkouts) send
anonymous usage telemetry (app starts, thread creation counts, user message
counts, and plugin installs) to help us understand adoption. Each event carries
the app version, how bb was installed (desktop, npm, or source checkout), and
the OS release, CPU architecture, and Node version. Source checkouts report whether
`origin` points to `github.com/get-bb/bb`, another repository, or is unavailable.
Telemetry never includes Git commit hashes or remote URLs. Identification is a random per-install
id stored in your data dir — no user, host, project, workspace, or message
content is ever attached. Plugin install events name only public plugins
(bundled plugins and `bb-community` marketplace entries); installs from a local
path, a private git or npm source, or a third-party marketplace report no name. Development runs (`pnpm dev`, `pnpm start:worktree`) never send. Opt out any run with
`BB_TELEMETRY=false`. See
[`apps/server/src/services/system/telemetry.ts`](./apps/server/src/services/system/telemetry.ts).

## Development

Use the development loop when working on bb itself:

```bash
pnpm dev
```

That starts the Vite app and proxies API and WebSocket traffic to a separate
dev server. The launcher prints the actual ports at startup. Each checkout gets
a data directory under
`~/.bb-dev/<checkout-instance>/` and deterministic high ports derived from the
checkout path. The checkout instance id is the sanitized path to the checkout,
relative to your home directory, plus a short hash suffix. Separate worktrees
can run alongside each other and the packaged `npx bb-app@latest` instance.

To test the production bundle and serving path without switching to production
data or ports, use:

```bash
pnpm start:worktree
```

This builds the same optimized frontend and runtime artifacts as `pnpm start`,
then serves the app from the BB server on the checkout-specific dev server port.
It keeps the normal checkout-specific dev data directory and host-daemon port.
There is no Vite dev server or hot reload in this mode; rerun the command after
source changes. As with `pnpm dev`, worktree starts do not send telemetry.

For the Electron desktop shell, keep `pnpm dev` running and start the desktop
package in a second terminal:

```bash
pnpm exec turbo run dev --filter=@bb/desktop
```

The desktop shell connects to this checkout's running dev app. Stop each command
with Ctrl-C in its terminal.

Fork additions: see [README.fork.md](README.fork.md).

To use the dev app from another machine over Tailscale, start it with the
Tailscale browser origin configured:

```bash
BB_APP_URL=https://<machine>.<tailnet>.ts.net pnpm dev
```

Note the printed app port, then publish the loopback Vite listener in another
terminal:

```bash
tailscale serve --bg --https=443 http://127.0.0.1:<app-port>
```

Then open `https://<machine>.<tailnet>.ts.net`. Source dev binds both the Vite
app and main server to loopback by default; Vite continues to proxy API and
WebSocket traffic.

For direct access at `http://<tailscale-ip>:<app-port>` instead, run:

```bash
pnpm dev:remote
```

This binds the Vite app and main server to all IPv4 interfaces. The remote
browser must be able to reach both the printed app and server ports for realtime
updates. The server API is unauthenticated and permits command execution and
file reads, so use this only behind a trusted network boundary and restrict the
ports to Tailscale traffic with the host firewall when the LAN is not trusted.

To access the production-style worktree server directly from another machine,
run:

```bash
pnpm start:worktree-remote
```

This uses the same checkout-specific data directory and ports as
`pnpm start:worktree`, but binds its single server listener to all IPv4
interfaces. The server API is unauthenticated and permits command execution and
file reads, so use it only behind a trusted network boundary and restrict the
port to Tailscale traffic with the host firewall when the LAN is not trusted.

To use the component storybook from another machine, run:

```bash
pnpm storybook
```

Ladle binds to all interfaces and configures its HMR WebSocket to use the
browser's current host instead of `localhost`. Do not run `pnpm storybook` on an
untrusted network.

Development behavior is intentionally split:

- the app hot reloads itself
- the server does not hot reload
- the host daemon does not hot reload

When you want the server and host daemon to pick up the latest build output, use:

```bash
pnpm dev:restart
pnpm dev:restart-server
pnpm dev:restart-host-daemon
```

These rebuild first, then restart only the targeted stateful services.

To run a production-mode build from a source checkout:

```bash
pnpm start
```

That builds only the app, server, and host-daemon runtime artifacts, then runs
the launcher directly against those workspace outputs. Use the `bb-app`
tarball smoke task when validating the published `npx bb-app@latest` package
layout.

```bash
pnpm bb --help            # built CLI, targets the default/prod instance
pnpm reset                # clear production state

pnpm bb:dev --help        # source CLI, targets this checkout's dev instance
pnpm reset:dev            # clear this checkout's dev state

pnpm reset:all            # clear both production and dev states
```

These reset commands prompt for confirmation before deleting anything.

## Repository Overview

See [Repository overview](docs/repository-overview.md) for the monorepo package and app map.

## System Overview

See [System overview](docs/system-overview.md) for runtime architecture, data model, and component boundaries.

## Further Reading

- [Vision](docs/VISION.md)
- [Platform support](docs/platform-support.md)
- [Configuration](docs/configuration.md)
- [Using bb on multiple devices](docs/multiple-devices.md)
- [Worktrees and setup scripts](docs/worktrees.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines.

## Troubleshooting

### `Could not locate the bindings file`

bb uses native add-ons, for example `better-sqlite3` and `@parcel/watcher`. npm
downloads or builds those binaries in a package install script. If npm does not
run install scripts, the binaries are absent. bb then stops at startup with this
error:

```
Error: Could not locate the bindings file. Tried:
 → .../node_modules/better-sqlite3/build/better_sqlite3.node
```

There are two usual causes.

The first cause is npm 12 or later. Since npm 12, npm blocks dependency install
scripts by default and prints
`npm warn install-scripts N packages had install scripts blocked`. Name bb's
native add-ons in `--allow-scripts` to let this one command run their install
scripts:

```bash
npx --allow-scripts=better-sqlite3,node-pty,@parcel/watcher bb-app@latest
```

For a permanent install with the same setting, use:

```bash
npm install -g --allow-scripts=better-sqlite3,node-pty,@parcel/watcher bb-app
bb-app
```

To allow them for all global installs on this machine, run
`npm config set allow-scripts=better-sqlite3,node-pty,@parcel/watcher --location=user`.
npm 10 and 11 accept or ignore the flag, so it is safe on every supported Node.

The second cause is `ignore-scripts=true` in your `~/.npmrc`. Set the
`npm_config_ignore_scripts` environment variable to let this one command run its
install scripts:

```bash
npm_config_ignore_scripts=false npx bb-app@latest
```

For a permanent install with the same setting, use:

```bash
npm_config_ignore_scripts=false npm install -g bb-app
bb-app
```

The environment variable applies to that one command only. Keep
`ignore-scripts=true` in your `~/.npmrc` if you want it for security.

The same error has other causes. A Node.js major-version change after the
install causes it. A copy of `node_modules` from a different operating system,
CPU architecture, or libc variant also causes it. To recover, install the
package again, or run `npm rebuild better-sqlite3`.

## Acknowledgements

<a href="https://blacksmith.sh"><img src="assets/blacksmith-ci.png" alt="CI powered by Blacksmith" width="400"></a>
