# Environment provider lifecycle

### Environment providers: core-owned lifecycle

Register resource operations with `bb.experimental_environments.register`.
Core owns launch attempts, cancellation, retry timing, attachment, retirement,
and removal; providers must not keep duplicate launch records or call
`sdk.environments.delete` to drive retirement. `icon` accepts host glyphs,
plugin-relative assets, and this plugin's declared namespaced icons (only agent
providers also accept a base64 image data URI), and
`app.slots.experimental_providerIcon` with `providerKind: "environment"` can
override it. The `@get-bb/plugin-sdk/environment-provider` entry exports the
operation types.

```ts
bb.experimental_environments.register({
  apiVersion: 2,
  id: "personal-workspace",
  displayName: "Personal workspace",
  description: "Create a personal directory without a project.",
  icon: "Folder",
  requires: { projectless: true },
  async create({ host, pathKey, report, signal }) {
    report.step("Creating directory");
    const { path } = await client.call(
      "createWorkspace",
      { pathKey },
      { hostId: host.id, signal },
    );
    return { status: "created", path, ownsPath: true };
  },
  async remove({ hostId, path, pathKey, signal }) {
    await client.call("removeWorkspace", { path, pathKey }, { hostId, signal });
    return { status: "removed" };
  },
});
```

`requires` declares four project facts. Every provider runs on the selected
machine; `projectCheckout` requires that machine's project directory;
`gitCheckout` implies `projectCheckout` and requires a committed git checkout;
`gitRemote` supplies the project's remote; `projectless` offers the provider
only outside projects and cannot combine with project requirements. Core
validates eligibility before creating the thread, and the operation contexts
are typed from `requires` and `inputs`. Discovery scoped to a machine omits
providers whose requirements are unmet; unscoped discovery includes providers
structurally eligible on any persistent machine.

`inputs` is an optional Standard Schema validator (including zod); core
parses the request and stores the parsed JSON, with schema defaults filled.
No schema means `inputs: null`. Parsed inputs are persisted on the environment
and are readable by every plugin through the SDK, including after the
environment is destroyed. They are configuration, not a credential store;
keep credentials in secret settings. A schema that does not accept `{}` needs
a frontend control: the `experimental_environmentProviderInputs` slot
(frontend-core-slots.md).

`availability` may return available, setup-required with a message, or
unavailable with a message for a project and machine; pickers probe it in the
background, and core checks it again for the selected provider and machine on
every thread creation. `validate` may accept or refuse
(`{ action: "refuse", message }`) the same request before a thread exists,
using the resolved project, host, checkout, remote and inputs. The optional
`experimental_existingPath(inputs)` selects a path from parsed inputs: core
reuses a recorded environment at that path on the selected host instead of
calling `create`, and null requests normal creation. Create waits for startup
registrations to settle, then rejects an unknown provider id; existing threads
wait if their registered provider disappears. `bb.experimental_environments.recheck()`
asks core to re-ask this plugin's waiting provisioning now instead of at its
scheduled time.

`create` receives the resolved facts, thread, `suggestedBranchName`,
monotonic attempt, `pathKey`, `report`, and an abort signal, and always builds
a fresh environment. It is one long call with no overall timeout and must be
idempotent for `pathKey`: after a process or plugin restart, core calls it
again with the same attempt and pathKey. Return `created` with `path`,
explicit `ownsPath` and optional `mergeBaseBranch`, or `failed` with a
message. When core reuses an environment row your provider already owns at
that path, a reported `mergeBaseBranch` replaces the recorded one, `null`
clears it, and omitting it keeps it; a failed create is terminal, and a retry is an explicit new attempt
on the same environment row after cleanup. `report.step` and `report.log`
stream durable progress while the call runs.

`await context.experimental_claimPath(path)` on the create and restore
contexts atomically reserves a directory on the selected host for this launch before
workspace mutations. It returns false if another unattached launch holds the
host/path, this attempt is no longer creating, or this attempt already
reserved another path; repeating the same claim succeeds. Core keeps the claim
through attachment or completed cancellation cleanup, including after failed
creation, and normalizes trailing slashes. Check existing attached threads
after claiming and before mutating a shared checkout.
`bb.sdk.environments.list({ hostId, path })` compares stored paths without
contacting hosts.

A thread whose environment was destroyed gets it back only when the user asks
for a restore and the provider declares the optional `restore`: it receives
the same facts, with the inputs the environment was created with, plus
`previous: { environment, resource }` describing the removed environment, and
decides what restoring means, such as checking the recorded branch out again.
Without it, core never rebuilds a destroyed environment and its threads report
it unavailable.

A created result may carry a private JSON `resource` capped at 16 KiB. Core
stores it on the environment row and never includes it in responses or
events; restore and removal receive it, and completed removal clears it. On
cancellation core aborts create, waits for it to stop, then calls `remove`
with nullable `environment`, `hostId` and `path`, plus `pathKey`, `resource`,
`attempt`, `report`, and a new signal. Remove must clean everything for the
pathKey even when create never returned a path, and returns removed or
failed(message). Failed removal persists and retries after 60 seconds.

The optional `policy` sets `retireGraceMs` (five minutes by default; null
keeps the environment indefinitely) and `pathKeys` (`"per-thread"` by default,
or `"per-attempt"`). Retirement starts after the last live thread archives or
is deleted; rebuilds use fresh path keys. Environment responses expose only
the read-only lifecycle projection: phase, retireAt, and teardown
status/attempt/message.

Core runs `.bb-env-setup.sh` on the environment's host after `create` returns
`ownsPath: true`, and `.bb-env-teardown.sh` before `remove`; providers never
call these hooks, and attached paths (`ownsPath: false`) never run them. Each
has a 15-minute timeout, and its output goes to the launch report. Setup
failure fails the launch. Teardown failure is reported, and removal continues
only after the script is confirmed terminated; if a daemon restart loses that
confirmation, core reports an unknown outcome and blocks automatic cleanup
instead of rerunning the script. Provider-specific preparation runs inside
`create` first (for example, Worktree copies `.worktreeinclude` files).
