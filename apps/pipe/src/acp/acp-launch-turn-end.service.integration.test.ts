import { afterAll, expect, test } from "bun:test";
import { CARRIED_TEST_MS, endsOf, listedNow } from "./_acp-carried-rows-scene.ts";
import {
  broughtTo,
  errorOf,
  firstUseLaunched,
  openCallShown,
  ROW_STATES,
  recordedOf,
  SETTLE_MS,
  STOPPED,
  stopOf,
  turnEnded,
  witnessOf,
} from "./_acp-launch-reuse-scene.ts";
import {
  announcedCommand,
  commandCall,
  isProcessRunning,
  recorded,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned, waitFor } from "./_acp-owned-processes.ts";
import { COMMAND, CONVERSATION, inReconnectScene, OPEN_CALL } from "./_acp-reconnect-scene.ts";
import { type Launched, startedUnder } from "./_acp-reconnect-shells.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * A command whose turn ends over its open call before `agy` named its task, by an interrupt or by itself, takes by
 * its call's id only what the id held as the turn ended. `agy` may use the id again once the turn is over: its hook
 * then records the next use's launch under that id before the translator is told of the use, and nothing recorded
 * says which use a launch found there is of. So a launch first read under the id after the turn's end is never that
 * command's, on its connection, after its `agy` is lost or in the session that resumes it; and a command whose own
 * launch was recorded when its turn ended is still stopped as itself. Through the real sessions, drawers, hook,
 * shims, folders, leases and real shells: no command but the one a Stop is of is ever signalled.
 */

afterAll(endOwned);

const UNIDENTIFIED = {
  subtype: "error",
  error: "stop_task: seatd-pipe could not identify this command's launch, so nothing was stopped",
};

/** The step `agy` uses the call's id again at, and the task it would make of that use: a name that is its alone. */
const NEXT_STEP = 9;
const NEXT_TASK = `${CONVERSATION}/task-${NEXT_STEP}`;

/** How `agy` ends the turn over the open call. Either way the row is told no end, and stays listed as running. */
const TURN_ENDS = [
  { ended: "was interrupted", stopReason: "cancelled" },
  { ended: "ended by itself", stopReason: "end_turn" },
] as const;

/** Each way the turn ends, with the row in each place Desktop may ask about it. */
const CASES = TURN_ENDS.flatMap((turn) => ROW_STATES.map((state) => ({ ...turn, state })));

/**
 * `agy` uses the call's id again: its hook is asked at the next use's own step and a real shell runs that use, while
 * the translator has been told nothing of it. Answers that shell.
 */
async function nextUseLaunchedUnseen(witness: LaunchWitness, started: End[]): Promise<Launched> {
  const call = { ...commandCall(OPEN_CALL, COMMAND, CONVERSATION), stepIdx: NEXT_STEP };
  const shell = startedUnder(witness, started, { command: await announcedCommand(witness, call) });
  await waitReady(shell);
  await recorded(witness, NEXT_TASK);
  return shell;
}

test.each(CASES)(
  "a command whose turn $ended with no launch recorded is never given the launch its call's id finds afterwards, its row $state: its Stop is refused, nothing is signalled, it stays listed, and the id's next use runs on",
  async ({ stopReason, state }) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const open = await openCallShown(scene);
        const witness = witnessOf(scene);
        // The turn ends over the call while no hook has announced it: its row stays shown.
        await turnEnded(scene, stopReason);
        const next = await nextUseLaunchedUnseen(witness, started);
        const recordedSince = await recordedOf(witness, open);

        const desktop = await broughtTo(state, scene, { witness, rows: [open] });
        expect(errorOf(await desktop.stop(open, "open"))).toEqual(UNIDENTIFIED);
        expect(endsOf(desktop, open)).toEqual([]);
        expect(listedNow(desktop)).toContain(open);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(next.pid)).toBe(true);

        // Asked again, with nothing new recorded: the refusal stands, and nothing is signalled.
        expect(errorOf(await desktop.stop(open, "open-again"))).toEqual(UNIDENTIFIED);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(next.pid)).toBe(true);
        expect(next.signalCode).toBeNull();
        // What the folder recorded of the row since the turn's end: a row no launch is looked up for.
        expect(recordedSince.launch).toBe("unnamed");
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "when agy ends the turn by itself, the command stays listed until its launch is seen gone without a Stop or a report",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const row = await openCallShown(scene);
        const own = await firstUseLaunched(witnessOf(scene), started);
        await turnEnded(scene, "end_turn");
        expect(listedNow(scene)).toContain(row);
        expect(isProcessRunning(own.pid)).toBe(true);
        expect(scene.logs).toContainEqual(expect.stringContaining("outcome=turn_end_exit_unconfirmed"));

        // Only the test ends the shell. The watch can observe its exit, but cannot say how it ended.
        endEach(started);
        await own.exited;
        await waitFor(() => !listedNow(scene).includes(row), "the row to leave the list", scene.isOver);
        expect(endsOf(scene, row)).toEqual([]);
        expect(scene.logs).toContainEqual(expect.stringContaining("outcome=turn_end_exit_seen_by_watch"));
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test.each(CASES)(
  "a command whose own launch was recorded when its turn $ended is stopped as itself, its row $state: its own shell alone exits, and the id's next use runs on",
  async ({ stopReason, state }) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const open = await openCallShown(scene);
        const witness = witnessOf(scene);
        // The hook announced the call and a real shell runs it; the turn then ends over it.
        const own = await firstUseLaunched(witness, started);
        await turnEnded(scene, stopReason);
        const next = await nextUseLaunchedUnseen(witness, started);

        const desktop = await broughtTo(state, scene, { witness, rows: [open] });
        expect(await stopOf(desktop, { row: open, shell: own, requestId: "own" })).toEqual(STOPPED);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(next.pid)).toBe(true);
        expect(next.signalCode).toBeNull();
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
