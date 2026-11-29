import { describe, expect, test } from "bun:test";
import { createDaemonLifecycle } from "./daemon-lifecycle-blocks.service.ts";

describe("daemon lifecycle block coordinator", () => {
  test("arms blocks once in registration order and stops them once in reverse LIFO order", async () => {
    const events: string[] = [];
    const lifecycle = createDaemonLifecycle([
      {
        name: "first",
        arm: (): void => {
          events.push("arm:first");
        },
        stop: (): void => {
          events.push("stop:first");
        },
      },
      {
        name: "second",
        arm: (): void => {
          events.push("arm:second");
        },
        stop: (): Promise<void> => {
          events.push("stop:second");
          return Promise.resolve();
        },
      },
    ]);

    lifecycle.armAll();
    lifecycle.armAll();
    await lifecycle.stopAll();
    await lifecycle.stopAll();

    expect(events).toEqual(["arm:first", "arm:second", "stop:second", "stop:first"]);
  });

  test("settledAll waits until every block's in-flight work resolves", async () => {
    const gate = Promise.withResolvers<void>();
    let isDrained = false;
    const lifecycle = createDaemonLifecycle([
      { name: "stateless" },
      {
        name: "async-worker",
        settled: (): Promise<void> => gate.promise,
      },
    ]);

    const draining = lifecycle.settledAll().then((): void => {
      isDrained = true;
    });
    await Promise.resolve();
    expect(isDrained).toBe(false);

    gate.resolve();
    await draining;
    expect(isDrained).toBe(true);
  });
});

describe("stopping the blocks when one fails", () => {
  test("a block whose stop throws still lets the blocks before it stop, and stopAll rejects naming it", async () => {
    const stopped: string[] = [];
    const lifecycle = createDaemonLifecycle([
      {
        name: "messaging-pump",
        stop: (): void => {
          stopped.push("messaging-pump");
        },
      },
      {
        name: "turn-inbox",
        stop: (): Promise<void> => Promise.reject(new Error("the socket would not close")),
      },
      {
        name: "drained-recovery",
        stop: (): void => {
          throw new Error("the retry timer was already gone");
        },
      },
    ]);

    const failure = await lifecycle.stopAll().then(
      (): unknown => undefined,
      (error: unknown): unknown => error,
    );

    expect(stopped).toEqual(["messaging-pump"]);
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure).toMatchObject({
      message: "2 daemon block(s) did not stop cleanly",
      errors: [
        { message: "the drained-recovery block did not stop" },
        { message: "the turn-inbox block did not stop" },
      ],
    });
  });
});
