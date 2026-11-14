# API audit list (fork)

Fork entries for `api_to_audit.md`. Each heading names the upstream section the text belongs to; sections without an upstream counterpart sit at the position noted.

## `bb.ui.requestInput` `experimental_holdToolCall`

`bb.ui.requestInput`'s options accept an optional `experimental_holdToolCall`
boolean. Default (`false`/absent) keeps today's behavior: inside a native tool's
`execute`, the tool call is detached and answered at once with a waiting notice,
and the eventual result reaches the agent as a later message. When set, the tool
call instead stays blocked until the form settles, and the interaction is bound
to the thread's active turn (`turnId` is populated from the active turn), so the
turn-bound send/steer/dispatch guards treat the thread as busy. Direct starts
are rejected while queued sends can wait for resolution, matching a provider's
native question. Used by the
bundled `ask-user-question` plugin so an unanswered question halts the turn
rather than letting the agent proceed.

Before stabilizing: audit the held-open tool-call transport (a blocking form can
hold the daemon→server request open up to the form timeout; forwarded tool calls
use a 65-minute transport ceiling), the turn-bound interaction lifecycle
(steer/edit/queue while pending, and abort on thread stop/delete, plugin dispose,
session revocation, and server-move), and concurrency (the
one-active-interaction-per-thread guard is the only cap on held-open calls).
Decide whether turn-binding should be inferred from the renderer/policy on the
server rather than carried as a public option.

Placement: before "## `app.commands.register`".

## `bb.ui.requestInput` `experimental_requireAppAnswer`

**What it does.** `bb.ui.requestInput`'s options accept an optional
`experimental_requireAppAnswer` boolean. Default (`false`/absent) keeps today's
behavior: any caller of `POST /threads/:id/interactions/:interactionId/respond`
can answer the form. When set, the server refuses an answer unless the request
carries an app surface in `x-bb-app-surface` (`desktop`, `web` or `mobile`).
A missing, `api` or unknown value counts as `api` and gets
`403 app_answer_required` ("This form must be answered in the bb app."); the form
stays pending, so a later app answer succeeds, and the server logs a warning
with the thread id and interaction id and no payload. The check runs after the
waiter lookup and before the already-submitting check, so a refused caller never
sees `409`. The flag lives on the in-memory plugin waiter only: after a server
restart the form has no waiter, and the respond route cancels it as it does for
any waiter-less form, so nothing is credited.

Every live answer to a plugin form records `answeredVia: "app" | "api"` on its
`plugin_submitted` resolution. It is absent on late-answer recoveries and on
resolutions stored before this field existed, where it means the origin was not
recorded. `HOST_DAEMON_PROTOCOL_VERSION` is not bumped: the resolution union is
also the `resolution` of the `interactive.resolve` host command, but
`plugin_submitted` never crosses that wire (provider plugin-extension forms resolve with
`request_answer`), and the nested object is not strict, so an older daemon drops
the key. Host-daemon-contract tests check the new parser and the pinned previous
plugin-resolution parser, including removal of the new optional key by the previous parser.

**Who uses it.** No bundled core caller uses this option. A plugin can apply it
to its approval forms. The option does not establish who answered.

**Deliberate exception.** This is an exception to the `AGENTS.md` rule that every
end-user feature is usable through the SDK and `bb` CLI: `vbb thread interactions
respond` is refused on a flagged form by design. The CLI needs no change; it
prints the 403 message and exits non-zero.

**Limits (deterrent only).** The local API authenticates nobody, and
`x-bb-app-surface` is a self-declared telemetry header. A `curl` that sends the
header, or an agent that drives the real app through browser automation, still
answers the form. Native plan approvals (Claude Code's ExitPlanMode card) are not
covered: `vbb thread interactions approve <id> --self` still resolves them.

Before stabilizing: a real resolver identity in core (who answered, not which
client claimed to) replaces the header, and the option is then either dropped or
re-expressed as "requires a human identity". Audit whether `answeredVia` should
become a resolver identity on every resolution kind, and whether other
interaction kinds need the same gate.

## `bb.ui.requestInput` `experimental_detachOnAbort`

**What it does.** `bb.ui.requestInput`'s options accept an optional
`experimental_detachOnAbort` boolean. It is valid only together with
`experimental_holdToolCall`; `requestInput` throws
`ui.requestInput experimental_detachOnAbort requires experimental_holdToolCall`
otherwise. Absent, nothing changes: a held form whose tool call is aborted is
cancelled with `request-aborted`, as `ask-user-question` relies on.

With the option, inside a native tool's `execute`, a round-trip abort while the
form is pending (the provider cancelled the call, the turn ended, or the
transport dropped) does not abort `ctx.signal`. The call takes the detach path
that a form without the hold takes (`PluginToolCallRegistry` `detachWith`, then
`deliverDetachedToolResult`), and core adds no second delivery path. In the same
step the server clears the row's `turnId` with a conditional update (`status =
'pending'` and `turnId IS NOT NULL`) and appends a thread-scoped `pending`
lifecycle event. The form no longer binds a turn, so sends, queue dispatch and
edits are not blocked. The detach writes the lifecycle event only and does not
emit `interaction.pending` again, so a plugin that notifies on that event is
called once per form. The plugin's `execute` keeps waiting. When it returns after
an answer, its return value reaches the agent as a `tool-result-delivered` message
that starts or steers a turn. With no active turn at request time (no `heldTurnId`),
or outside a tool call, the option has no effect and an abort cancels the form.

A detached form is marked by a flag on the in-memory interaction waiter. `turnId
IS NULL` cannot mark it, because every non-held plugin form also has a null
`turnId`. The shared interrupt helper takes an exclusion list of ids built from
flagged waiters, so every interrupt call site applies the exemptions in one place.

**`heldTurnId`.** Every `plugin_submitted` resolution of a form opened with
`experimental_holdToolCall` inside a turn records `heldTurnId` (the turn that held
it), whether the form was still held or detached when answered. Only core writes
it, from the waiter, and the generic resolve route rejects plugin rows, so the
agent cannot write the key. It is an optional key like `answeredVia`.
`HOST_DAEMON_PROTOCOL_VERSION` is not bumped: `plugin_submitted` never crosses the
`interactive.resolve` wire and the nested object is not strict, so an older daemon
drops the key. Host-daemon-contract tests check the new parser and the pinned
previous plugin-resolution parser, including removal of the key by the previous
parser. No daemon code changes.

**Order independence.** A form is spared only once it is detached, and a stop,
a provider exit or a host-loss settle can arrive before the tool call's
round-trip abort does. So every sparing interrupt first detaches each opted-in
held form of the threads it covers that is not detached yet: it clears the row's
`turnId`, appends the thread-scoped `pending` event, flags the waiter, and detaches
the tracked tool call as the abort path does (the round-trip request is answered
with the cancelled-call notice, `ctx.signal` is not aborted). A later round-trip
abort, or `abortPluginToolCallsForThreads` with the sparing option, then leaves
both alone. The detach callback is idempotent. A stop on the holding turn
therefore detaches the form. A held form that did not opt in is not detached and
is closed by every one of these events.

**Which events spare and which close a detached form.**

- Spare: the provider process exiting; a host daemon restart; a lost host
  connection (including a lost-session settle after an imported snapshot); the
  idle provider session reaper and the idle-thread release it leads to; and every
  stop or finalize reason except machine removal: `manual-stop`,
  `host-daemon-restarted`, `host-connection-lost`, `provider-turn-idle` and
  `question-unanswered`. The answer starts a fresh turn and needs no provider
  session.
- Close: Cancel on the form, thread delete, thread archive (archiving closes
  every opted-in form of the thread, detached or not, and aborts the detached
  calls), plugin dispose or update, the form timeout (up to 60 minutes for
  auto-review's plan form), machine removal (`host-removed`), and a server restart
  (the waiter lives in memory, so the row closes as `server-restarted`).
- A non-held form, and a held form without the option, are closed by all of these
  as before.

**After a detach only a submitted answer is delivered.** When a detached form
ends in any cancelled outcome (Cancel, timeout, plugin dispose, thread delete,
archive, machine removal or any other reason), core does not deliver the tool
result: the interaction service marks the tool call that `requestInput` captured,
and the registry checks the mark before `onDetachedResult`. No message is queued
and no agent turn starts, whatever `execute` returns after the close; its whole
return value is dropped, including the result of a later form in the same call.
Each drop logs the thread id, interaction id and reason. An answer is delivered as
decided. A Cancel on a form that never opted in still delivers its result.

**A second form from a detached call.** If a detached tool call calls
`requestInput` with `experimental_holdToolCall` again, the new form is not bound
to the turn that happens to be active: it opens thread-scoped (`turnId` null, no
hold, no `heldTurnId`), flagged as detached, so it follows the same spare, close
and no-delivery rules.

**Limits (deterrent only).** `answeredVia: "app"` rests on the self-declared
`x-bb-app-surface` request header, and the local API authenticates nobody. A `curl`
that sends the header, or an agent that drives the real app, passes
`experimental_requireAppAnswer`. Detach widens the window: without it the form dies
when the turn ends, so an agent has one turn to try. With it, the form stays
pending for the whole form lifetime (up to 60 minutes) while the agent can start
new turns. `heldTurnId` records that the form was held in a turn. It does not show
who answered. This option does not close the gap.

**Core callers.** None in this repository. The `auto-review` plugin's plan
approval form is the intended consumer.

**Stabilization criteria.** Bind answers to a real app-session identity instead of
the `x-bb-app-surface` header before the option leaves `experimental_` or is
treated as secure. Audit the races between detach, answer and stop: an abort that
lands while an answer awaits `describeSubmission`, an abort that arrives after
`turn/completed`, and a stop that arrives between the abort and the detach.
Decide whether `ask-user-question` should adopt the option, and whether detach
should become the default behavior of the hold. Then run the audit, rename
project-wide, and remove this entry.

## `experimental_thread.turnWatchdog` (`PluginThreadEventPayloads`)

**What it does.** Core produces this event in `runProviderTurnWatchdogSweep` when
the watchdog acts on the active turn. `action: "notify"` fires when idle time first crosses
`providerTurnIdleNotifyMs` and the turn is still running. `action: "interrupt"`
fires when the turn crosses `providerTurnIdleInterruptMs`. Core emits it before
requesting the stop, so the payload thread status is still `active`. The
push-notifications plugin consumes this event. The payload includes the standard
`ThreadResponse` DTO, which can contain a user-written title or fallback, plus
`elapsedMs`, `thresholdMs`, and `action`. The additional watchdog fields contain
no prompt or output snapshots. Consumers must apply their existing privacy policy
before forwarding the DTO.

**Docs.** [Backend events](../plugins/bb-guide/skills/bb-plugin-authoring/references/backend-events.md).

**Audit before stabilizing.** Confirm the payload answers what a notifier needs
without replaying the event log. Decide whether `notify` and `interrupt` should
stay one event with an `action` discriminant or split into two named events.
Confirm consumers apply their privacy policy before forwarding the `ThreadResponse`
DTO. Stabilization includes the project-wide rename and removing this entry.

## `experimental_nativeRootsHostContract` (`@get-bb/plugin-sdk/host`)

Replaces the input description ("Input is `{ providerId, cwd: string | null }`. Output is `{ skills, commands }`, each a") in the entry for the one-method host RPC contract (`resolveNativeRoots`):

The one-method host RPC contract (`resolveNativeRoots`). Input is
`{ providerId, cwd: string | null, bridgeOptions? }`; `bridgeOptions` is the
provider's registered `experimental_bridgeOptions`, sent only when non-empty,
so a plugin that registers several providers from one host entry (the Claude
Code profiles) can resolve each provider's own roots. Compatibility limit: the
server sends `bridgeOptions` whenever a provider declares non-empty
`experimental_bridgeOptions` (ACP providers always do). A third-party resolver
bundled with an older SDK whose input schema is strict rejects that input, and
the server falls back to the declared roots with a warning. Output is `{ skills, commands }`, each a
list of host-absolute roots with `origin`, `recursive`, `ancestors`,
`namePrefix`, and a `shape` that tells the daemon how to read the root.

New text after the audit question about the 256-root cap:

Confirm that optional registered bridge options remain sufficient to distinguish
profile providers without exposing unrelated registration data.

## `bb.sdk.threads.experimental_backgroundTaskOutput`

**What it does.** `GET /threads/:id/background-tasks/:itemId/output` returns `{ state, text, truncated, totalBytes }` for a `local_bash` background command: the tail (default 64 KiB, at most 1 MiB, `tailBytes`) of the task's output file, read through the host daemon with a size read followed by a tail read, retried with backoff on `file_changed`. `state` is `available`, `pending` (file not yet created while the task runs), `busy` (the file kept changing), or `unavailable` (not a trusted `local_bash` task of that thread, no host or environment, a daemon file error, or the file is gone after the task ended). The core SDK takes `{ threadId, itemId, tailBytes?, signal? }`. The server only reads the `claude-<uid>/…/tasks/<familyId>.output` path it recorded from the task's own events, never a caller-supplied path, and never returns the host path.

**Core callers.** The command-output panel on the background-commands banner (`useThreadBackgroundTaskOutput`) and `vbb thread background --task`.

**Stabilization criteria.** Decide whether other providers' background tasks should be readable, whether `tailBytes` and the `busy`/`pending` states belong in the stable contract, and whether output should stream instead of being polled. Then run the audit, rename project-wide, and remove this entry.

## `bb.sdk.threads.experimental_executionProfile`

Placement: before `PluginSettingDescriptor.experimental_optionLabels`.

**What it does.** `GET /threads/:id/execution-profile` returns `lastRequested`, thread `overrides`, `nextTurn`, and `executed`. `executed` is `null` until a provider reports its active execution. When present, it contains the provider model and nullable reasoning, permission, and service-tier values plus `reportedAt`, the server receipt time.

**Core callers.** `vbb thread show` uses this method. Older servers return 404, and the CLI omits the execution section.

**Stabilization criteria.** Confirm provider report semantics and receipt-time meaning across supported providers. Then run the audit, rename project-wide, and remove this entry.

## `bb.providers.register` (`experimental_bridgeOptions`, `experimental_visibility`, and the `experimental_providerBridge` artifact export)

New text after "every bridge launch as provider-scoped static options.":

The Claude Code plugin is a second consumer: its profiles use it for
plugin-owned profile config beyond launch metadata, either `{ claudeConfigDir }`
(a login profile) or `{ claudeAuthTokenFile, claudeEnv }` (a token profile). The
bridge re-validates both shapes with the same rule helpers as the plugin's
settings schema, and a token profile carries only the token file's path and an
allowlisted env, never the token. Weigh this use when deciding whether static
options survive beside `deriveProviderOptions`.

Replaces audit item 2 in the same entry:

2. **Icon URL shape.** A path, a declared icon, or a base64
   `data:image/{svg+xml,png,webp}` URI of at most 32 KiB (artwork a plugin reads
   at runtime, such as the ACP plugin's user-chosen icon files) is snapshotted
   at registration and served from `/api/v1/system/providers/<id>/logo`; a host glyph name
   yields a null `logoUrl` and no server-side resolution. Decide whether the
   host should resolve declared glyph names for providers the way it does for
   plugin branding, and decide the logo route's cache policy, before either
   freezes into clients.

## `experimental_useSidebarThreads` / `experimental_useSidebarThreadActions` (`@get-bb/plugin-sdk/app`)

Replaces the sentence "**Kept experimental (2026-08-22).** There are no consumers. Items 4 (a":

**Kept experimental (2026-08-22).** No consumers at the audit; the read hook
has had them since 2026-09-04 (provider-usage) and 2026-09-21 (thread-list's
`use-sidebar-data`). Thread-list became the first in-repo consumer of the
`indicator` field in the 2026-10-21 waiting-kind split (below). Items 4 (a

New paragraph after the audit item that ends "documented "treat unknown as none" rule is enough." and before item 3 ("Unread semantics."):

   **2026-10-21.** The first kind split shipped under this rule. Degradation
   by plugin: one that forwards `thread.indicator` to
   `experimental_ThreadStatusGlyph` gets the new icons unchanged; one that
   hand-rolls a glyph switch on `indicator` draws nothing for the two new
   kinds until it adopts the `waiting-for-*` → `waiting-for-input` fallback;
   an un-rebased thread-list fork that resolves from `hasPendingInteraction`
   keeps the generic glyph. The gap is accepted knowingly, and the
   `waiting-for-*` prefix fallback is the mitigation for future kind splits.
   Thread-list became the first in-repo consumer of the `indicator` field in
   this change.

## `app.slots.experimental_threadInfoRow` / `app.slots.experimental_threadInfoSection` (and related Info-list members)

Replaces the line "Docs: `frontend-registration.md`, `frontend-components.md`.":

Docs: `frontend-thread-slots.md`, `frontend-components.md`.

## `app.slots.experimental_composerAside` (`@get-bb/plugin-sdk/app`)

Renders a plugin component in the gutter to the right of an open thread's
composer, once per pane with that pane's `threadId`. Registration is
`{ id, title, component }`. The host wraps the component in one region
landmark named with `title`, sized to the gutter: the width is the space right
of the thread column minus the table-of-contents reserve, at most 18rem; the
height is capped (`max-h-48`) and scrolls (`overflow-y-auto`). The region is
hidden when that space is narrower than about 15rem — a pane narrower than
about 1240px. A mount whose output has no element child (null or text-only)
gets `hidden`, so no empty landmark is exposed, and one that scrolls gains a
tab stop so keyboard users can reach the overflow. A crash removes only that
pane's copy.

**Core callers.** None: the slot is render-only and performs no core action.

Docs: `frontend-registration.md`.

**Audit before stabilizing.**

1. **Budget and height.** The cap is 18rem wide and `max-h-48` tall. Decide
   whether that survives three plugins registering, and whether the host needs
   an overflow rule across slots instead of per-slot scrolling.
2. **TOC coexistence.** The width reserves 3.5rem for the table-of-contents
   rail and its padding. Confirm the reserve still matches the rail after any
   rail resize, and that the aside never sits under it.
3. **Left vs right gutter.** The aside only hangs right of the column. Decide
   whether a left placement or a column-side choice belongs in the contract.
4. **Other composers.** The slot is only on the thread-detail composer.
   Decide whether the root compose screen, plugin panels, and embedded chats
   want the same slot or stay host-only.
5. **Per-pane mounting.** Confirm plugins handle mounting once per pane with
   their own `threadId`, and that a crash in one pane cannot disable
   another's copy.

## `PluginSidebarThread.pendingInteractionKind` / `PluginThreadStatusThread.pendingInteractionKind` (`@get-bb/plugin-sdk/app`)

**What it does.** Both thread types carry the kind of the thread's pending
interaction (`ThreadPendingInteractionKind | null`; `null` when nothing is
pending). `experimental_resolveThreadStatus` maps it to two extra
`PluginSidebarThreadIndicator` values: `waiting-for-plan-approval` for
`plan_approval` and `waiting-for-answer` for `question`. Any other kind gives
`waiting-for-input`. For a collapsed group, the indicator uses the kind that
the thread and all its pending hidden threads share; mixed kinds give
`waiting-for-input`. Core's sidebar glyph and the `thread-list` plugin use the
same resolver.

**Audit before stabilizing.** The field is required, so a plugin that builds
these objects itself must set it (`null` is valid). Objects from a plugin built
against an older SDK omit it, and the resolver treats that as
`waiting-for-input`. Decide whether the field becomes optional or
`experimental_`-prefixed before it goes upstream, and whether other interaction
kinds need their own indicator.

## `bb.sdk.experimental_coldStorage`

**What it does.** `status({ signal? })` reads `GET /cold-storage/status`, `settings({ signal? })` reads `GET /cold-storage/settings`, and `updateSettings({ enabled?, moveAfterDays?, signal? })` sends `PATCH /cold-storage/settings`. The settings are `enabled` (default `false`) and `moveAfterDays` (a whole number from 1 to 3650, or `null` for Never; default 7). The server validates them at the route and rejects unknown keys, an empty update and out-of-range values with HTTP 400. The status reports the eligible, pending and cold thread counts, the last move failure with its category, thread and attempts, the next retry time, logical bytes moved and restored, bytes the database file shrank after moves, the auto vacuum mode, and the separate sizes of the database, its WAL, free pages, live cold files and obsolete cold files.

**Core callers.** The core Settings → Valksor controls (`apps/app/src/components/settings/ColdStorageSettings.fork.tsx`) and `bb settings cold-storage` (`apps/cli/src/commands/settings-cold-storage.fork.ts`), which call this same area. The server's background mover reads the same settings through `getColdStoragePolicy`.

**Stabilization criteria.** The settings controls live in the core Settings → Valksor tab and `bb settings cold-storage`; that placement is decided. Decide whether the status fields (especially `returnedBytes` and the separate file sizes) belong in the stable contract, and whether the mover needs a manual "run now" operation. Then run the audit, rename project-wide, and remove this entry.

## `bb.sdk.experimental_spaces`

**What it does.** `list({ signal? })` reads `GET /spaces`, `get({ id, signal? })` reads `GET /spaces/:id` (the Space plus its threads and model-generated summaries), `create({ name, brief?, directoryRoot?, projectIds?, signal? })` sends `POST /spaces`, `update({ id, name?, brief?, directoryRoot?, projectIds?, archived?, signal? })` sends `PATCH /spaces` (archive and unarchive are `update({ archived })`), and `delete({ id, signal? })` sends `DELETE /spaces`. A Space is a named group of threads from any project, or from no project, with a brief (at most 20000 characters) and a directory: `<data dir>/spaces/<id>` on the thread's machine, or `<directoryRoot>/.bb/spaces/<id>` when `directoryRoot` is set. Each `Space` also carries `archivedAt` (epoch milliseconds or `null`), `directoryRoot` (the real path, or `null`), `directoryLocked` (`true` once the Space has a project-less thread that is not deleted; the root then cannot change, HTTP 409 `space_directory_in_use`), `projectIds` (the allowed projects; empty means any project and no routing) and `directory` (the effective directory). The server validates `directoryRoot` when it is set (absolute or `~/`, existing, a directory, not inside a git work tree; HTTP 400 `invalid_request`), rejects an unknown or personal id in `projectIds` (HTTP 400), and refuses a request from a thread (CLI caller-thread header) that sets `directoryRoot`, `projectIds` or `archived` (HTTP 403 `space_policy_user_only`). `list` includes archived Spaces. An explicit thread create or move into an archived Space is refused (HTTP 400 `space_archived`), and a create or move of a thread whose project is not on a non-empty allowed list is refused (HTTP 400 `invalid_request`). The server rejects a name over 120 characters, a duplicate name (HTTP 409 `space_name_conflict`) and an unknown id (HTTP 404 `space_not_found`). A brief written from a thread is refused with HTTP 400 when it has invisible or bidirectional control characters, a role-like prompt tag, a prompt injection phrase, a private key, a token or a credential assignment. The server learns the thread from the CLI caller-thread header, so `briefUpdatedBy` names that thread; an edit without it names the user (`null`). `delete` returns the threads to their projects, removes their summaries and keeps the directory, which the response returns. Every call also changes the sidebar bootstrap `spaces` list. `threads.create`, `threads.update` and `threads.list` take `spaceId`.

**Core callers.** The `bb space` commands (`apps/cli/src/commands/space.fork.ts`, including `archive`, `unarchive`, `--directory` and `--project`), the thread create and move checks (`apps/server/src/services/threads/thread-create.fork.ts`, `thread-space-update.fork.ts`), `bb thread spawn|update|list --space`, and the status area behind `bb status`, which read this same area and the thread `spaceId` field.

**Stabilization criteria.** Decide whether the brief safety check belongs on the route or on a stable plugin hook, whether `directoryRoot` and `projectIds` belong in one `policy` object, whether a thread may have more than one Space, and whether `get` should page its threads. The summaries are written by a later change; confirm their `kind` field before it ships. Then run the audit, rename project-wide, and remove this entry.

## `bb.agents.contributeInstructions` context `experimental_spaceId`

**What it does.** The context that `bb.agents.contributeInstructions` passes to the provider is `{ threadId, projectId, experimental_spaceId }`. `experimental_spaceId` is the id of the Space the thread belongs to (`Thread.spaceId`), or `null` when the thread is not in a Space. The server reads it from the thread each time it resolves the runtime command config, so a thread moved to another Space gets the new id the next time its session is constructed. The id only routes content; it is not an access check.

**Core callers.** The runtime config that builds the instruction sections (`apps/server/src/services/threads/thread-runtime-config.ts`) fills the field from the thread. The first-party memory plugin reads it to add the Space's memories to the catalog it contributes.

**Stabilization criteria.** Decide whether plugins need the Space name or brief in the same context, and whether the field should be part of one stable thread-scope object that also carries `projectId`. Then run the audit, rename project-wide, and remove this entry.

## `PluginSidebarThread.experimental_spaceId`

**What it does.** Each `PluginSidebarThread` carries `experimental_spaceId`: the id of the Space the thread belongs to (`ThreadListEntry.spaceId`), or `null` when it is in none. It is copied once in `toPluginSidebarThread`, so a thread moved to another Space gets a new DTO with the new id. The id only routes: look the Space up in `PluginSidebarThreadsState.experimental_spaces`.

**Core callers.** The same `toPluginSidebarThread` conversion feeds every plugin-built thread list and the sidebar thread view that `experimental_useSidebarThreads` returns. No core row renders the field; the Space grouping of the sidebar is a plugin's job.

**Stabilization criteria.** Decide whether a thread may have more than one Space, and whether the field belongs next to `sectionId` as one stable grouping object. Then run the audit, rename project-wide, and remove this entry.

## `PluginSidebarThreadsState.experimental_spaces`

**What it does.** `experimental_useSidebarThreads` returns `experimental_spaces`: every Space as `ExperimentalPluginSidebarSpace` (`id`, `name`, `brief`, `directory`, `createdAt`, `updatedAt`, times in epoch milliseconds), in the server's order. The list comes from the `spaces` field of the sidebar bootstrap response, which now also carries `archivedAt`, `directoryRoot`, `directoryLocked` and `projectIds` per Space (the plugin type does not expose them yet), so it updates with the same cache as `sections`. It is empty while `status` is `"loading"` or `"error"`. The server-only `briefUpdatedBy` field is not exposed.

**Core callers.** The composer's Space picker (`apps/app/src/components/promptbox/NewThreadComposer.space.fork.tsx`) reads the same bootstrap `spaces` list, sorted by name, so plugin lists and the core picker show the same Spaces.

**Stabilization criteria.** Decide whether plugins also need the Space's threads or summaries here, or only through `bb.sdk.experimental_spaces`, and whether `directory` should be exposed to the browser at all. Then run the audit, rename project-wide, and remove this entry.

## `BbNavigate.toCompose` `placement.experimental_spaceId`

**What it does.** The `placement` option of `toCompose` accepts `experimental_spaceId?: string | null`. `useBbNavigate().toCompose` passes the whole `placement` object in the router location state; the root compose screen reads `experimental_spaceId` from it and selects that Space in the composer's Space picker. Omitted, `null`, empty, or an id with no Space in the sidebar bootstrap data selects no Space. The selection is held in memory only: it is cleared after a thread is created, and a composer opened without a placement starts with no Space. With a Space and no project, the thread runs in the Space directory through the `space-workspace` environment; with a project, only `spaceId` is added to the create request.

**Core callers.** The composer's Space picker writes the same selection state when the user picks a Space, and `RootComposeView` reads and clears it on submit.

**Stabilization criteria.** Decide whether the Space belongs in `placement` (which files the thread) or in a separate `spaceId` option next to `projectId`, and whether the selection should survive a reload. Then run the audit, rename project-wide, and remove this entry.

## `bb.sdk.threads.experimental_restoreHistory`

**What it does.** `POST /threads/:id/history/restore` starts, or retries after a failure, loading a thread's history from cold storage and returns `{ state: "ready" }` or `{ state: "restoring", processedRows, totalRows }`. A restore that cannot start answers with the stored reason: HTTP 503 `restore_busy` or `restore_failed` (retryable), or HTTP 409 `history_unavailable` (permanent). The core SDK takes `{ threadId, signal? }`.

**Core callers.** The thread view's Retry action for a failed history load and `bb thread history restore`.

**Waiting.** With `wait: true` the method polls the route once a second until the history is ready, a restore fails (the stored reason is thrown), or 5 minutes pass; `onProgress({ stage, processedRows, totalRows })` reports each poll. `bb thread history restore --wait` uses the same option.

**Stabilization criteria.** Decide whether the progress counts are stable across restore implementations and whether the wait should always be on. Then run the audit, rename project-wide, and remove this entry.

## `bb.sdk.threads.unarchive({ experimental_onHistoryRestore })`

**What it does.** `threads.unarchive` waits for a cold thread's history to restore. When the server answers `history_not_loaded`, `restore_in_progress` or `restore_busy`, the method retries the request once a second for up to 5 minutes; each answer calls the optional `experimental_onHistoryRestore({ stage, processedRows, totalRows })`. A restore failure or any other error is thrown at once. When the 5 minutes pass, the last pending error is thrown and the restore keeps running on the server.

**Core callers.** The thread list's unarchive action, the plugin-bound `bb.sdk.threads.unarchive`, and `bb thread unarchive`, which print progress through the same option.

**Stabilization criteria.** Decide whether the progress callback belongs on every long-running SDK call and whether the deadline should be a caller option. Then run the audit, rename project-wide, and remove this entry.

## `ExperimentalHostPaths.internal_DO_NOT_USE_rootDataDir` (`@get-bb/plugin-sdk/host`)

Placement: after the entry "Host plugin foundation", which describes `experimental_paths`.

**What it does.** `context.experimental_paths.internal_DO_NOT_USE_rootDataDir` is the absolute path of the host daemon's own data directory: the value the daemon reports as `host_daemon_sessions.data_dir`, not the plugin's `dataDir`, which lives below it at `plugins/<plugin id>/host-data`. The daemon passes it to each host worker as a process argument, so no server/daemon wire message carries it. The test harness (`experimental_createHostEntryHarness`) defaults it to `/test/data-root` and accepts an override through `experimental_paths`.

**Only caller.** `plugins/environment-space-workspace`, whose host entry creates `<root>/spaces/<spaceId>`. The `internal_DO_NOT_USE_` prefix marks the member as not part of the plugin API.

**Exposure.** Every host plugin can read this value, and all host plugins run as the same OS user as the daemon, so the value grants no access a host plugin lacks already. Do not treat it as a boundary.

**Stabilization criteria.** Do not stabilize. Replace it with a narrower per-purpose path, for example a core-owned Space directory API, before any third-party plugin needs it. Then remove this entry and the member.
