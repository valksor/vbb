import { createDeferredPromise } from "@bb/test-helpers";
import { describe, expect, it, vi } from "vitest";
import {
  createLifecycleDedupers,
  THREAD_STORAGE_DELETION_CONCURRENCY,
} from "./lifecycle-dedupers.js";

describe("lifecycle dedupers settled", () => {
  it("waits for queued storage deletions and starts none after it resolves", async () => {
    const dedupers = createLifecycleDedupers();
    const total = THREAD_STORAGE_DELETION_CONCURRENCY + 2;
    const gates = Array.from({ length: total }, () =>
      createDeferredPromise<void>(),
    );
    let closed = false;
    const startedAfterClose: number[] = [];
    const started: number[] = [];
    gates.forEach((gate, index) => {
      dedupers.threadStorageDeletions.enqueue(async () => {
        if (closed) startedAfterClose.push(index);
        started.push(index);
        await gate.promise;
      });
    });
    expect(started).toHaveLength(THREAD_STORAGE_DELETION_CONCURRENCY);

    const settled = dedupers.settled(5_000);
    let resolved = false;
    void settled.then(() => {
      resolved = true;
      closed = true;
    });
    for (const gate of gates.slice(0, -1)) gate.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resolved).toBe(false);
    expect(started).toHaveLength(total);

    gates.at(-1)?.resolve();
    await expect(settled).resolves.toBe(true);
    expect(startedAfterClose).toEqual([]);
  });

  it("waits for queued message dispatch", async () => {
    const dedupers = createLifecycleDedupers();
    const gate = createDeferredPromise<void>();
    void dedupers.queuedMessageDispatch.run("thr_1", () => gate.promise);

    const settled = dedupers.settled(5_000);
    let resolved = false;
    void settled.then(() => {
      resolved = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resolved).toBe(false);

    gate.resolve();
    await expect(settled).resolves.toBe(true);
  });

  it("reports a timeout and stops draining once the timeout wins", async () => {
    const dedupers = createLifecycleDedupers();
    const gate = createDeferredPromise<void>();
    void dedupers.track(gate.promise);
    const deletionsSettled = vi.spyOn(
      dedupers.threadStorageDeletions,
      "settled",
    );

    await expect(dedupers.settled(5)).resolves.toBe(false);
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deletionsSettled).not.toHaveBeenCalled();
  });
});
