Run a command in a desktop terminal

`bb run-in-terminal` takes a command from a file (or `-` for standard input)
and opens one of the user's terminal applications to run it. Use it when an
agent cannot run a command itself and pasting the command into chat would leave
the user to copy it by hand.

  bb run-in-terminal <command-file>      Use `-` to read the command from stdin
  --cwd <dir>                            Working directory (default: current directory)
  --language <sh|bash|zsh|shell>         Shell language tag of the command (default: sh)
  --target <target-id>                   Open target ID (default: the first target that can run commands)

On success it prints the terminal target that received the command, for example
`Command sent to Terminal (terminal)`. This acknowledges launch, not command
completion. The command runs on this machine
through the local bb host daemon: `BB_HOST_DAEMON_PORT` is used when set,
otherwise the CLI discovers the local daemon ports from the bb server and
probes them in order. On macOS the run-capable targets are Terminal.app, iTerm2,
Ghostty, and Tabby; Linux terminals are supported through their platform
terminal target. Tabby shows its own `Run "<path>"?` confirmation before every
command. Because this command reports success before Tabby's prompt, cancelling
that prompt means the command never runs and a terminal handoff stays pending
until you report an outcome.

Safety: the command executes in the user's terminal application with that
terminal's own system permissions (macOS TCC grants), not inside any bb
sandbox. For targets that type the command into a shell, shell history records
the wrapper command, which contains the working directory and a temporary
script path; the command text itself does not enter shell history. Tabby runs
the script directly, so it adds nothing to shell history. Prefer this command
only for text the user has seen.

Failures exit non-zero with a reason: the local daemon is unreachable, the
daemon's `runCommandEnabled` gate is off (`npx bb-app client run-command on`
re-enables it), no terminal target can run commands, or the language tag is not
one of sh, bash, zsh, shell.

Terminal handoffs

For interactive commands, agents should use the `bb_request_terminal_command`
core tool. It creates a request for the user and returns without waiting. The
user launches the command and reports its outcome. The agent then verifies the
requested effect. An acknowledgement means only that the command was sent to a
terminal. The request stays pending until the user reports an outcome.

  bb terminal-handoff create <command-file|-> --thread <id> --cwd <absolute-path> --language <sh|bash|zsh|shell> --reason <text>
  bb terminal-handoff show <id>
  bb terminal-handoff run <id> [--target <id>] [--again]
  bb terminal-handoff resolve <id> --outcome <completed|failed|cancelled> [--details <text>]

Each CLI create makes a new request. Tool retries for the same authenticated
call return the existing request. Agents can create and inspect requests for
their own thread; only the user can launch a request or report an outcome.
Failure details are optional and apply only to a failed outcome. Use `--json`
for the interaction returned by the server.

The execution machine is bound to the thread when the request is created.
Command launching must be enabled on that machine. BB does not replay a launch
automatically. After an acknowledged or uncertain launch, check the terminal
before using `--again`. BB does not collect desktop terminal output or exit
status. For managed terminal output and exit status, use `bb terminal run` or
`bb terminal wait`. The direct `bb run-in-terminal` command remains launch-only.
