# CLI, Guide, And Skill (fork)

## End of "CLI, Guide, And Skill"

Headless Linux ARM64 deployment and the local-only `vbb maintenance` command
family are documented in [linux-arm64-vps.md](linux-arm64-vps.md). Keep that
guide, `vbb guide maintenance`, and the bb-cli command index aligned whenever
maintenance flags, TTL bounds, phases, paths, or recovery behavior change.

## vbb command surfaces

The CLI targets `http://127.0.0.1:38886`. `BB_SERVER_URL` overrides that, and when it is unset, `BB_SERVER_PORT` sets the port. The CLI does not check which product answers on that address. `vbb status` prints a warning when the server's `/health` does not report vbb, and `vbb updates app apply` refuses such a server and changes nothing. Every other command acts on whatever server answers.

`vbb plugin install <source> --disabled` installs the plugin disabled, so its runtime never starts. If the plugin is already installed, the existing enabled state is kept, so `--disabled` never disables an enabled plugin and a reinstall never re-enables a disabled one. The command then prints "<id> was already installed; left enabled." The flag applies to `git:`, `path:`, `builtin:` and `npm:` sources, and the CLI refuses it for catalog entries.

`vbb maintenance db-backups list [--json]` lists the database copies that vbb takes before a migrating start, with name, size, date, and kind (pinned or rolling). `vbb maintenance db-backups prune [--include-pinned] [--json]` deletes the rolling copies, and with `--include-pinned` also the pinned `bb-pre-vbb-*` copy. Both read the data directory files directly, so they run while no server is up. Keep them aligned across `vbb guide maintenance`, the bb-cli command index, and the README restore steps.

The app launcher takes the command names `start`, `stop`, `config`, `env`, `client`, and `host-daemon`. A plugin may register a command with one of those names, but `vbb <name>` goes to the launcher, so the plugin command runs as `vbb plugin run <id>`. The CLI logs a warning when a plugin registers one. The list is `BRAND_APP_COMMAND_NAMES` in `packages/config/src/brand.fork.ts`.

The upstream guide templates and skill references keep their bb command text. The build rewrites it to `vbb` when it generates `templates.generated.ts` and when it bundles skills, so do not edit those files for the rename. See `packages/domain/src/brand-text.fork.mjs`.
