import { expect, test } from "bun:test";
import { parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { createFleetObserver } from "./fleet-observer.service.ts";
import type { TaskStore } from "./task-store.port.ts";

export function runObserverContract(open: () => TaskStore & Disposable): void {
  test("a stopping pipe retires its live prompts and retains the observed ending once", () => {
    using store = open();
    const seatName = parseSeatName("worker");
    if (!seatName.ok) {
      throw new Error("invalid test seat");
    }
    const seat = seatName.value;
    const observer = createFleetObserver("boot", { now: () => 1, ledger: () => store });
    const episode = parseSeatId("seat_1");
    observer.fact({ kind: "entered", revision: 1, seat, episode, pid: 1, from: "spawning", phase: "live" });
    observer.meter(seat, {
      input: { isMetered: true, questions: 1, approvals: 1, isTurnOpen: true, results: 0 },
      owner: () => ({ id: "build", attempt: 1 }),
      account: () => undefined,
    });
    observer.fact({ kind: "entered", revision: 2, seat, episode, pid: 1, from: "live", phase: "killing" });
    // The second is a program its launcher started since, which the kill ends too.
    for (const pid of [1, 2]) {
      expect(
        observer.describe({
          seat,
          pid,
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
    }
    observer.fact({ kind: "removed", revision: 3, seat, episode });
    expect(store.interventions().map((observation) => observation.kind)).toEqual(["observed", "ended"]);
  });
}
