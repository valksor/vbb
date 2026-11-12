import { createDeferredPromise } from "@bb/test-helpers";
import { describe, expect, it } from "vitest";
import { createLifecycleDedupers } from "../../src/lifecycle-dedupers.js";
import { createAsyncRerunner } from "../../src/services/lib/async-deduper.js";

describe("createAsyncRerunner", () => {
  it("starts the first task synchronously", async () => {
    const runner = createAsyncRerunner<string>();
    const calls: string[] = [];

    const completion = runner.run("thread", async () => {
      calls.push("task");
    });

    expect(calls).toEqual(["task"]);
    await completion;
  });

  it("runs a task requested as the completed drain is settling", async () => {
    const runner = createAsyncRerunner<string>();
    const calls: string[] = [];
    const trailing = createDeferredPromise<void>();

    const first = runner.run("thread", async () => {
      calls.push("first");
    });
    queueMicrotask(() => {
      queueMicrotask(() => {
        void runner
          .run("thread", async () => {
            calls.push("trailing");
          })
          .then(trailing.resolve, trailing.reject);
      });
    });

    await Promise.all([first, trailing.promise]);
    expect(calls).toEqual(["first", "trailing"]);
  });

  it("runs the latest task requested while the key is in flight", async () => {
    const runner = createLifecycleDedupers().threadProvisionAdvance;
    const firstStarted = createDeferredPromise<void>();
    const releaseFirst = createDeferredPromise<void>();
    const calls: string[] = [];

    const first = runner.run("thread", async () => {
      calls.push("first");
      firstStarted.resolve();
      await releaseFirst.promise;
    });
    await firstStarted.promise;
    const superseded = runner.run("thread", async () => {
      calls.push("superseded");
    });
    const latest = runner.run("thread", async () => {
      calls.push("latest");
    });

    expect(calls).toEqual(["first"]);
    releaseFirst.resolve();
    await Promise.all([first, superseded, latest]);
    expect(calls).toEqual(["first", "latest"]);
  });

  it("runs a pending task after the in-flight task rejects", async () => {
    const runner = createAsyncRerunner<string>();
    const firstStarted = createDeferredPromise<void>();
    const releaseFirst = createDeferredPromise<void>();
    const calls: string[] = [];

    const first = runner.run("thread", async () => {
      calls.push("first");
      firstStarted.resolve();
      await releaseFirst.promise;
      throw new Error("first failed");
    });
    await firstStarted.promise;
    const pending = runner.run("thread", async () => {
      calls.push("pending");
    });
    releaseFirst.resolve();

    await Promise.all([
      expect(first).rejects.toThrow("first failed"),
      expect(pending).rejects.toThrow("first failed"),
    ]);
    expect(calls).toEqual(["first", "pending"]);
  });
});

describe("lifecycle work settling", () => {
  it("settled waits for a running task and its trailing rerun, and absorbs a failure", async () => {
    const runner = createAsyncRerunner<string>();
    const release = createDeferredPromise<void>();
    const calls: string[] = [];

    const first = runner.run("thread", async () => {
      calls.push("first");
      await release.promise;
      throw new Error("first failed");
    });
    const trailing = runner.run("thread", async () => {
      calls.push("trailing");
    });
    const caught = Promise.allSettled([first, trailing]);

    let settled = false;
    const waiting = runner.settled().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    release.resolve();
    await waiting;
    expect(calls).toEqual(["first", "trailing"]);
    await caught;
  });

  it("settled resolves at once when nothing is pending", async () => {
    await createAsyncRerunner<string>().settled();
    await expect(createLifecycleDedupers().settled(1_000)).resolves.toBe(true);
  });

  it("track hands back the same promise and keeps settled waiting until it ends", async () => {
    const dedupers = createLifecycleDedupers();
    const release = createDeferredPromise<string>();

    const work = release.promise;
    expect(dedupers.track(work)).toBe(work);

    let settled = false;
    const waiting = dedupers.settled(5_000).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    release.resolve("done");
    await waiting;
    expect(settled).toBe(true);
  });

  it("track keeps settled waiting through work that fails, without a second rejection", async () => {
    const dedupers = createLifecycleDedupers();
    const release = createDeferredPromise<void>();
    const failing = dedupers.track(release.promise);
    const observed = expect(failing).rejects.toThrow("late failure");

    const waiting = dedupers.settled(5_000);
    release.reject(new Error("late failure"));
    await waiting;
    await observed;
  });

  it("settled also covers work tracked while it is waiting", async () => {
    const dedupers = createLifecycleDedupers();
    const firstRelease = createDeferredPromise<void>();
    const secondRelease = createDeferredPromise<void>();
    const order: string[] = [];

    void dedupers.track(
      firstRelease.promise.then(() => {
        order.push("first");
        void dedupers.track(
          secondRelease.promise.then(() => {
            order.push("second");
          }),
        );
      }),
    );

    const waiting = dedupers.settled(5_000).then(() => order.push("settled"));
    firstRelease.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(order).toEqual(["first"]);
    secondRelease.resolve();
    await waiting;
    expect(order).toEqual(["first", "second", "settled"]);
  });
});

describe("lifecycle work settling timeout", () => {
  it("gives up on work that never ends and reports it", async () => {
    const dedupers = createLifecycleDedupers();
    void dedupers.track(createDeferredPromise<void>().promise);

    await expect(dedupers.settled(20)).resolves.toBe(false);
  });
});
