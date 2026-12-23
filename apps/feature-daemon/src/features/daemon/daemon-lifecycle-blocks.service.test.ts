import { describe, expect, test } from "bun:test";
import { createDaemonLifecycle } from "./daemon-lifecycle-blocks.service.ts";

describe("daemon lifecycle block coordinator", () => {
  test("arms once in registration order, waits for all workers, then stops once in reverse order", async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const events: string[] = [];
    const lifecycle = createDaemonLifecycle([
      { name: "stateless" },
      {
        name: "first",
        settled: () => first.promise,
        arm: (): void => {
          events.push("arm:first");
        },
        stop: (): void => {
          events.push("stop:first");
        },
      },
      {
        name: "second",
        settled: () => second.promise,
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
    const drained = lifecycle.settledAll().then(() => events.push("drained"));
    second.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["arm:first", "arm:second"]);
    first.resolve();
    await drained;
    await lifecycle.stopAll();
    await lifecycle.stopAll();
    expect(events).toEqual(["arm:first", "arm:second", "drained", "stop:second", "stop:first"]);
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
