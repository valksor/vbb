# Changelog (fork)

Fork entries that sit above the `## 0.48.0` heading in `CHANGELOG.md`.

**Unreleased**

- Add a **Valksor** tab to Settings that holds the settings vbb adds: quick replies and the terminal default (moved from General and Files), cold storage (moved from Archived threads), and a link row to the Claude Code profiles on the Claude Code plugin page.
- Add **Checkout, then branch** beside checkout-then-worktree. Threads can create or select a branch in the same checkout before editing, with shared-checkout admission checks and interrupted-operation recovery in metadata, SDK, and CLI (`--promote branch`).
- Fix Claude Code threads on token-profile accounts failing to start in Accept Edits and Approve-for-me modes with "Cannot use both a settings file path and the sandbox option". The sandbox now goes into the token settings file.
- Add `experimental_requireAppAnswer` to `bb.ui.requestInput`. A plugin form that sets it refuses answers that do not come from the bb app (`403 app_answer_required`, for example `bb thread interactions respond`) and stays pending. Every live plugin-form answer now records `answeredVia` (`app` or `api`) on its resolution.
- Add `experimental_detachOnAbort` to `bb.ui.requestInput`, valid only with `experimental_holdToolCall`. A held form whose tool call is aborted (the provider cancelled the call or the turn ended) now stays pending: it leaves its turn, stops blocking sends, and its answer reaches the agent as a new turn. A stop, a provider exit or a host loss that arrives before the abort detaches the form too, and a detached form survives them, the idle session reaper and a user stop. Cancel, thread delete, thread archive, plugin update, timeout, machine removal and a server restart close it, and after a detach only a submitted answer starts an agent turn. Answers to a held form record `heldTurnId` on the resolution.
