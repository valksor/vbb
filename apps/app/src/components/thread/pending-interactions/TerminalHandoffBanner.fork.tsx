import { useId, useRef, useState } from "react";
import type {
  TerminalHandoffInteraction,
  TerminalHandoffResolution,
} from "@bb/domain";
import { Button } from "@bb/shared-ui/button";
import { PersistentResponsiveDrawerShell } from "@bb/shared-ui/responsive-overlay";
import { useHosts } from "@/hooks/queries/host-queries";
import {
  useTerminalHandoffMutations,
  useTerminalHandoffTargets,
} from "@/hooks/mutations/terminal-handoff-mutations.fork";
import { getMutationErrorMessage } from "@/lib/mutation-errors";
import { PendingInteractionShell } from "./PendingInteractionShell";

export function TerminalHandoffBanner({
  interaction,
  threadId,
  collapsedByDefault,
}: {
  interaction: Pick<TerminalHandoffInteraction, "id" | "payload">;
  threadId: string;
  collapsedByDefault: boolean;
}) {
  const [targetId, setTargetId] = useState<string | null>(null);
  const [failureDetails, setFailureDetails] = useState("");
  const [showFailure, setShowFailure] = useState(false);
  const [confirmRepeat, setConfirmRepeat] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const guard = useRef(false);
  const repeatTitleId = useId();
  const mutations = useTerminalHandoffMutations(threadId);
  const targets = useTerminalHandoffTargets(interaction.id);
  const hosts = useHosts({ enabled: true }).data;
  const machine =
    hosts?.find((host) => host.id === interaction.payload.hostId)?.name ??
    interaction.payload.hostId;
  const terminals = (targets.data?.targets ?? []).filter(
    (target) => target.kind === "terminal" && target.capabilities.runCommand,
  );
  const storedTarget =
    interaction.payload.launch.state === "unattempted"
      ? null
      : interaction.payload.launch.targetId;
  const desiredTarget = targetId ?? storedTarget;
  const selected =
    desiredTarget && terminals.some((target) => target.id === desiredTarget)
      ? desiredTarget
      : "";
  const launchState = interaction.payload.launch.state;
  const busy =
    launchState === "launching" ||
    mutations.launch.isPending ||
    mutations.resolve.isPending;
  const repeated =
    launchState === "acknowledged" || launchState === "uncertain";
  const stateText =
    launchState === "unattempted"
      ? "Waiting to run"
      : launchState === "launching"
        ? "Opening terminal"
        : launchState === "acknowledged"
          ? "Sent to terminal. Command completion is not confirmed."
          : launchState === "uncertain"
            ? "BB could not confirm whether the command started. Check the terminal before running it again."
            : interaction.payload.launch.errorMessage;
  const targetError = targets.error
    ? getMutationErrorMessage({
        error: targets.error,
        fallbackMessage: "Could not load terminal targets.",
      })
    : null;
  const availability =
    targets.data && !targets.data.enabled
      ? "Command launching is disabled on the execution machine. Enable it before running this command."
      : targets.data && terminals.length === 0
        ? "No supported terminal is available on the execution machine."
        : null;
  const performLaunch = async (again: boolean) => {
    if (guard.current || busy) return;
    guard.current = true;
    setError(null);
    setConfirmRepeat(false);
    try {
      await mutations.launch.mutateAsync({
        handoffId: interaction.id,
        again,
        ...(selected ? { targetId: selected } : {}),
      });
    } catch (cause) {
      setError(
        getMutationErrorMessage({
          error: cause,
          fallbackMessage: "Could not open the terminal.",
        }),
      );
    } finally {
      guard.current = false;
    }
  };
  const resolve = async (resolution: TerminalHandoffResolution) => {
    if (guard.current || busy) return;
    guard.current = true;
    setError(null);
    try {
      await mutations.resolve.mutateAsync({
        handoffId: interaction.id,
        ...resolution,
      });
    } catch (cause) {
      setError(
        getMutationErrorMessage({
          error: cause,
          fallbackMessage: "Could not resolve the terminal handoff.",
        }),
      );
    } finally {
      guard.current = false;
    }
  };
  return (
    <>
      <PendingInteractionShell
        label="Run command in terminal"
        title="Run command in terminal"
        expandedByDefault={!collapsedByDefault}
        errorMessage={error ?? targetError ?? availability}
        testId="terminal-handoff-banner"
        footer={
          <>
            <Button
              size="sm"
              disabled={
                busy || targets.isPending || !!targetError || !!availability
              }
              onClick={() =>
                repeated ? setConfirmRepeat(true) : void performLaunch(false)
              }
            >
              {repeated ? "Run again" : "Run in terminal"}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void resolve({
                  kind: "terminal_command_outcome",
                  outcome: "completed",
                })
              }
            >
              I finished
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                showFailure
                  ? void resolve({
                      kind: "terminal_command_outcome",
                      outcome: "failed",
                      ...(failureDetails ? { details: failureDetails } : {}),
                    })
                  : setShowFailure(true)
              }
            >
              It failed
            </Button>
            {targetError || availability ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || targets.isFetching}
                onClick={() => {
                  void targets.refetch();
                }}
              >
                Refresh terminals
              </Button>
            ) : null}
            {repeated ? (
              <span className="text-xs text-muted-foreground">
                This closes the handoff. It does not stop a command that is
                already running.
              </span>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void resolve({
                  kind: "terminal_command_outcome",
                  outcome: "cancelled",
                })
              }
            >
              Cancel
            </Button>
          </>
        }
      >
        {() => (
          <div className="space-y-2 text-xs">
            <pre className="whitespace-pre-wrap break-words font-mono">
              {interaction.payload.command}
            </pre>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
              <dt>Directory</dt>
              <dd>{interaction.payload.cwd}</dd>
              <dt>Machine</dt>
              <dd>{machine}</dd>
              <dt>Shell</dt>
              <dd>{interaction.payload.language}</dd>
              <dt>Reason</dt>
              <dd>{interaction.payload.reason}</dd>
              <dt>Terminal</dt>
              <dd>
                <select
                  aria-label="Terminal"
                  value={selected}
                  onChange={(event) => setTargetId(event.target.value)}
                  disabled={busy || terminals.length === 0}
                >
                  <option value="">First available terminal</option>
                  {terminals.map((target) => (
                    <option key={target.id} value={target.id}>
                      {target.label}
                    </option>
                  ))}
                </select>
              </dd>
            </dl>
            <p>{stateText}</p>
            {showFailure ? (
              <div>
                <label>
                  What happened?
                  <textarea
                    aria-label="What happened?"
                    placeholder="Add details if you want."
                    value={failureDetails}
                    onChange={(event) => setFailureDetails(event.target.value)}
                  />
                </label>
              </div>
            ) : null}
          </div>
        )}
      </PendingInteractionShell>
      <PersistentResponsiveDrawerShell
        open={confirmRepeat}
        labelledBy={repeatTitleId}
        onOpenChange={(open) => setConfirmRepeat(open)}
      >
        <div className="space-y-3 p-4">
          <h2 id={repeatTitleId}>
            This command may already have run. Run it again?
          </h2>
          <Button variant="outline" onClick={() => setConfirmRepeat(false)}>
            Cancel
          </Button>
          <Button disabled={busy} onClick={() => void performLaunch(true)}>
            Run again
          </Button>
        </div>
      </PersistentResponsiveDrawerShell>
    </>
  );
}
