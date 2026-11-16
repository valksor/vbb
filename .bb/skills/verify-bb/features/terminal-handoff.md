# Terminal handoff

Use the isolated source app and matching source CLI described in the main
verification skill. Record results separately for each step.

## Prerequisites

Use a disposable thread, a connected execution machine, an installed supported
terminal, and command launching enabled on that machine. Use harmless commands
and a disposable working directory. Use the source CLI against the same server.
Record unavailable platform prerequisites in the run evidence. A Chromium pass does not verify iOS.

## Journey

1. In an assistant message, open an unlabelled code block with Run as shell.
   Select a shell explicitly and check that the exact command is retained.
   Check that an unlabelled user message has no such action and that a tagged
   shell block still has its existing action.
2. Request a handoff through the core tool without a Markdown block. Confirm
   that the pending card appears. Reload the app and restart the server; confirm
   that the same request remains pending without an automatic launch.
3. Launch a harmless command. Try duplicate clicks. Confirm one launch and a
   pending request after acknowledgement. Check the target and machine, then
   try the explicit repeat action. Change the thread environment and confirm
   that a request bound to the old machine cannot launch on the viewer machine.
4. Report completed, failed with details, and cancelled on separate requests.
   Confirm that the agent receives the reported outcome and verifies the effect.
   Check that no captured output or exit code is invented.
5. Create and inspect requests through the source CLI and core SDK. Launch and
   resolve as the user. Confirm agent callers cannot launch or report outcomes.
   Check disabled capability and disconnected-host errors, then refresh targets.
6. Run a normal non-interactive command. Confirm that it does not create a
   terminal handoff. Record evidence and remove only the fixtures from this run.
