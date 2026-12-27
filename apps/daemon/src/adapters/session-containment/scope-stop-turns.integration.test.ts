import { expect, setDefaultTimeout, test } from "bun:test";
import type { ProcessFacts, Read } from "@seatd/host/process-facts.port";
import { parseSeatName } from "#kernel/seat-name.ts";
import { endAll, hostFacts, programArgv, type Started, sessionScopesOf, startIn } from "./_session-worlds.ts";

/*
 * A stop holds the daemon for one look at a time: between every two readings of the user's processes, one per look,
 * the event loop turns, so every other seat is served while a seat of thousands of processes is stopped. The process
 * table is the edge the test watches; the scope's processes, the stop and every reading are real.
 */

/** A stop that waits out its timeout and freezes what ignored its hangup, on a loaded host. */
const STOP_TEST_MS = 30_000;

setDefaultTimeout(STOP_TEST_MS);

/** How many times the loop has turned, counted by a callback that queues itself again on every turn. */
interface Turns {
  count: number;
  isRunning: boolean;
}

function countTurns(turns: Turns): void {
  if (!turns.isRunning) {
    return;
  }
  turns.count += 1;
  setImmediate(() => {
    countTurns(turns);
  });
}

/** The host's facts, noting the loop's turn count at each reading of the user's processes. */
function watched(
  facts: ProcessFacts,
  seen: { readonly turns: Turns; readonly atLooks: number[] },
): ProcessFacts {
  return {
    ...facts,
    ofUser: (): Read<readonly number[]> => {
      seen.atLooks.push(seen.turns.count);
      return facts.ofUser();
    },
  };
}

test("a stop of a scope whose processes ignore its hangup lets the loop turn between every two looks", async () => {
  const started: Started = { subprocesses: [], pids: [], scopes: new Set() };
  const turns: Turns = { count: 0, isRunning: true };
  const atLooks: number[] = [];
  const seen = { turns, atLooks };
  try {
    const scopes = sessionScopesOf(`/tmp/seatd-stop-turns-${crypto.randomUUID()}`, watched(hostFacts, seen));
    const seat = parseSeatName("stop-turns");
    if (!seat.ok) {
      throw new Error("bad seat name stop-turns");
    }
    const launch = scopes.prepare(seat.value, {});
    if (launch === undefined) {
      throw new Error("no launch for stop-turns");
    }
    await startIn(started, { launch, argv: programArgv({ kind: "ignoresStop" }) });
    countTurns(turns);
    expect(await scopes.stop(launch.scope)).toBe("stopped");
    const unturned = atLooks.filter((count, look) => look > 0 && count === atLooks[look - 1]);
    expect({ looks: atLooks.length > 2, unturned }).toEqual({ looks: true, unturned: [] });
  } finally {
    turns.isRunning = false;
    await endAll(started);
  }
});
