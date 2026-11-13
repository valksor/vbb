# Space directory

Gives a thread that belongs to a Space and has no project a working directory shared by the Space: `<daemon data dir>/spaces/<space id>` on the thread's machine. Every project-less thread of the Space on that machine uses the same directory and the same environment. Core adopts the recorded environment when this plugin returns a path that is already recorded.

Bundled and enabled by default. The app composer selects it for a project-less thread in a Space. From the CLI use `bb thread spawn --space <id> --environment-provider space-workspace --environment-inputs '{"spaceId":"<id>"}'`. The server requires the input id to match the thread's own Space. Use `bb environment providers --json` for availability.

Removing the environment never deletes the directory.

The host side reads the daemon data directory through `internal_DO_NOT_USE_rootDataDir`. It rejects an id that is not a single path segment, does not match the Space id format, or resolves outside `<data dir>/spaces/`.
