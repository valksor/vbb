# Space directory

Gives a thread that belongs to a Space and has no project a working directory shared by the Space on the thread's machine: `<daemon data dir>/spaces/<space id>`, or `<root>/.bb/spaces/<space id>` when the Space has a directory root. Every project-less thread of the Space on that machine uses the same directory and the same environment. Core adopts the recorded environment when this plugin returns a path that is already recorded.

Bundled and enabled by default. The app composer selects it for a project-less thread in a Space. From the CLI use `bb thread spawn --space <id> --environment-provider space-workspace --environment-inputs '{"spaceId":"<id>"}'`. The server requires the input id to match the thread's own Space. Use `bb environment providers --json` for availability.

Directory root: a Space can have a `directoryRoot`, a directory on the bb server's machine. The server validates it (absolute or `~/`, existing, not inside a git work tree), keeps its real path, and passes it as the `directoryRoot` input. A missing value means the data-dir path, so requests stored before this input existed still work. The server sets the input from the Space row on every create and refuses a `directoryRoot` that a client sends.

The host creates `<real root>/.bb/spaces/<space id>` lazily, when the first project-less thread of the Space provisions. It never creates the root. A missing root fails with an error that says the directory must exist on the machine that runs the thread; it never falls back to the data directory.

Removing the environment never deletes the directory, and deleting a Space never removes it either. `.bb/skills` and `.bb/AGENTS.md` under the root are not loaded: bb reads `.bb/` workspace files from the thread's own directory, not from its parents.

The host side reads the daemon data directory through `internal_DO_NOT_USE_rootDataDir`. It rejects an id that is not a single path segment, does not match the Space id format, or resolves outside `<data dir>/spaces/`. With a root, it requires an absolute root that exists and is a directory, refuses a symbolic link at `<root>/.bb` or `<root>/.bb/spaces`, and requires the created target to resolve to exactly `<real root>/.bb/spaces/<space id>`.
