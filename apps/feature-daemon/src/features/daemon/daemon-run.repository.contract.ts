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
  test("a first start finds no previous run", () => {
    expect(create().previous()).toBeUndefined();
  });

  test("a started run is the previous run, with its pid and start time, not ended", () => {
    const runs = create();
    const id = runs.start(FIRST_START, RUN_PID);
    expect(runs.previous()).toEqual({
      id,
      pid: RUN_PID,
      bootId: undefined,
      startedAt: FIRST_START,
      endedGracefullyAt: undefined,
      userManagerStopAt: undefined,
    });
  });

  test("a graceful end is recorded with its time", () => {
    const runs = create();
    const id = runs.start(FIRST_START, RUN_PID);
    runs.endGracefully(id, GRACEFUL_END);
    expect(runs.previous()?.endedGracefullyAt).toBe(GRACEFUL_END);
  });

  test("the previous run is the one started last, ended or not", () => {
    const runs = create();
    const first = runs.start(FIRST_START, 1);
    runs.endGracefully(first, FIRST_END);
    const second = runs.start(SECOND_START, 2);
    expect(second).not.toBe(first);
    expect(runs.previous()).toEqual({
      id: second,
      pid: 2,
      bootId: undefined,
      startedAt: SECOND_START,
      endedGracefullyAt: undefined,
      userManagerStopAt: undefined,
    });
  });

  test("ending an earlier run leaves the latest one as it was", () => {
    const runs = create();
    const first = runs.start(FIRST_START, 1);
    runs.start(SECOND_START, 2);
    runs.endGracefully(first, EARLIER_RUN_END);
    expect(runs.previous()?.endedGracefullyAt).toBeUndefined();
  });

  test("the first graceful end wins", () => {
    const runs = create();
    const id = runs.start(FIRST_START, 1);
    runs.endGracefully(id, FIRST_END);
    runs.endGracefully(id, REPEATED_END);
    expect(runs.previous()?.endedGracefullyAt).toBe(FIRST_END);
  });
}

function userManagerStopTests(create: () => DaemonRunRepository): void {
  test("a run records the kernel boot identity independently of its shutdown markers", () => {
    const runs = create();
    runs.start(FIRST_START, RUN_PID, { bootId: "first-boot" });
    expect(runs.previous()?.bootId).toBe("first-boot");
    runs.start(SECOND_START, RUN_PID, { bootId: "next-boot" });
    expect(runs.previous()?.bootId).toBe("next-boot");
  });
  test("a run whose stop was the user manager's says when that stop began, ended gracefully or not", () => {
    const runs = create();
    const id = runs.start(FIRST_START, 1);
    runs.recordUserManagerStop(id, USER_MANAGER_STOP);
    expect(runs.previous()).toMatchObject({
      endedGracefullyAt: undefined,
      userManagerStopAt: USER_MANAGER_STOP,
    });
    runs.endGracefully(id, GRACEFUL_END);
    expect(runs.previous()).toMatchObject({
      endedGracefullyAt: GRACEFUL_END,
      userManagerStopAt: USER_MANAGER_STOP,
    });
  });

  test("the first record of the user manager's stop wins", () => {
    const runs = create();
    const id = runs.start(FIRST_START, 1);
    runs.recordUserManagerStop(id, USER_MANAGER_STOP);
    runs.recordUserManagerStop(id, LATER_USER_MANAGER_STOP);
    expect(runs.previous()?.userManagerStopAt).toBe(USER_MANAGER_STOP);
  });

  test("the user manager's stop recorded on an earlier run leaves the latest one stopped on its own", () => {
    const runs = create();
    const first = runs.start(FIRST_START, 1);
    runs.start(SECOND_START, 2);
    runs.recordUserManagerStop(first, USER_MANAGER_STOP);
    expect(runs.previous()?.userManagerStopAt).toBeUndefined();
  });
}

/** The behavior every `DaemonRunRepository` adapter keeps. Each adapter's test calls this with its factory. */
export function describeDaemonRunRepositoryContract(
  adapterName: string,
  create: () => DaemonRunRepository,
): void {
  describe(`DaemonRunRepository contract: ${adapterName}`, () => {
    startAndEndTests(create);
    userManagerStopTests(create);
  });
}
