import { expect, test } from "bun:test";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { createFleetObserver } from "./fleet-observer.service.ts";
import type { TaskStore } from "./task-store.port.ts";

export function runObserverContract(open: () => TaskStore & Disposable): void {
  test("a stopping pipe retires its live prompts and retains the observed ending once", () => {
    using store = open();
    const seatName = parseSeatName("worker");
    const program = parseAbsolutePath("/bin/cat");
    if (!(seatName.ok && program.ok)) {
      throw new Error("invalid test seat");
    }
    const seat = seatName.value;
    const observer = createFleetObserver("boot", { now: () => 1, ledger: () => store });
    const run = { seat, pid: 1, scope: undefined, scopeStops: { attemptLimit: 1, retryDelayMs: 1 } };
    const row = {
      seat,
      pid: 1,
      executable: program.value,
      episode: parseSeatId("seat_1"),
      episodeLabel: undefined,
      isShell: false,
      isKillRequested: false,
    };
    observer.record(seat, { ...row, state: { ...run, kind: "live", spawnedAt: 1 } });
    observer.meter(seat, {
      input: { isMetered: true, questions: 1, approvals: 1, isTurnOpen: true, results: 0 },
      owner: () => ({ id: "build", attempt: 1 }),
      account: () => undefined,
    });
    observer.record(seat, {
      ...row,
      isKillRequested: true,
      state: { ...run, kind: "killing", scopeStopAttempts: 0, isScopeStopConfirmed: false, isStamped: false },
    });
    expect(
      observer.describe({
        seat,
        pid: 1,
        scope: undefined,
        name: seat,
        id: "seat_1",
        episodeLabel: undefined,
        hasExited: false,
        exit: undefined,
        workDir: undefined,
        group: undefined,
        work: undefined,
        isPipe: true,
        launch: undefined,
      }),
    ).toMatchObject({ process: "stopping", questions: null, approvals: null });
    observer.record(seat, undefined);
    expect(store.interventions().map((observation) => observation.kind)).toEqual(["observed", "ended"]);
  });
}
