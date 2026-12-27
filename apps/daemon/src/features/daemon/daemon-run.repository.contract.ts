import { describe, expect, test } from "bun:test";
import type { DaemonRunRepository } from "./daemon-run.repository.ts";

const RUN_PID = 4242;
const FIRST_START = 1000;
const FIRST_END = 2000;
const SECOND_START = 3000;
const EARLIER_RUN_END = 4000;
const REPEATED_END = 5000;
const GRACEFUL_END = 9000;
const USER_MANAGER_STOP = 8000;
const LATER_USER_MANAGER_STOP = 8500;

function startAndEndTests(create: () => DaemonRunRepository): void {
  test("only the first end is recorded, and the next run starts with no shutdown markers", () => {
    const runs = create();
    expect(runs.previous()).toBeUndefined();
    const id = runs.start(FIRST_START, RUN_PID);
    const first = {
      id,
      pid: RUN_PID,
      bootId: undefined,
      startedAt: FIRST_START,
      endedGracefullyAt: undefined,
      userManagerStopAt: undefined,
    };
    expect(runs.previous()).toEqual(first);
    runs.endGracefully(id, FIRST_END);
    runs.endGracefully(id, REPEATED_END);
    expect(runs.previous()).toEqual({ ...first, endedGracefullyAt: FIRST_END });
    const next = runs.start(SECOND_START, 2);
    expect(next).not.toBe(id);
    expect(runs.previous()).toEqual({ ...first, id: next, startedAt: SECOND_START, pid: 2 });
  });

  test("after a reboot with the same pid, only the new run's own first stop and graceful end count", () => {
    const runs = create();
    const first = runs.start(FIRST_START, RUN_PID, { bootId: "first-boot" });
    expect(runs.previous()?.bootId).toBe("first-boot");
    const second = runs.start(SECOND_START, RUN_PID, { bootId: "next-boot" });
    runs.endGracefully(first, EARLIER_RUN_END);
    runs.recordUserManagerStop(first, USER_MANAGER_STOP);
    expect(runs.previous()).toEqual({
      id: second,
      pid: RUN_PID,
      bootId: "next-boot",
      startedAt: SECOND_START,
      endedGracefullyAt: undefined,
      userManagerStopAt: undefined,
    });

    runs.recordUserManagerStop(second, USER_MANAGER_STOP);
    expect(runs.previous()).toMatchObject({
      endedGracefullyAt: undefined,
      userManagerStopAt: USER_MANAGER_STOP,
    });
    runs.recordUserManagerStop(second, LATER_USER_MANAGER_STOP);
    runs.endGracefully(second, GRACEFUL_END);
    expect(runs.previous()).toMatchObject({
      endedGracefullyAt: GRACEFUL_END,
      userManagerStopAt: USER_MANAGER_STOP,
    });
  });
}

/** The behavior every `DaemonRunRepository` adapter keeps. Each adapter's test calls this with its factory. */
export function describeDaemonRunRepositoryContract(
  adapterName: string,
  create: () => DaemonRunRepository,
): void {
  describe(`DaemonRunRepository contract: ${adapterName}`, () => {
    startAndEndTests(create);
  });
}
