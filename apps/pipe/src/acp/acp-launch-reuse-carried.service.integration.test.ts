import { afterAll, expect, test } from "bun:test";
import {
  CARRIED_TEST_MS,
  endsOf,
  lose,
  rowsShownFor,
  saidOf,
  shownTimes,
} from "./_acp-carried-rows-scene.ts";
import { taskRowId } from "./_acp-fake.ts";
import {
  errorOf,
  laterUseLeftRunning,
  recordedLaunchOf,
  reusedWithEarlierShellAlive,
  SECOND_USE,
  SETTLE_MS,
  turnCancelled,
  witnessOf,
} from "./_acp-launch-reuse-scene.ts";
import { commandRun } from "./_acp-launch-session-scene.ts";
import {
  commandAllowedBySession,
  commandCall,
  isProcessRunning,
  recorded,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import {
  COMMAND,
  CONVERSATION,
  inReconnectScene,
  OPEN_CALL,
  type ReconnectScene,
} from "./_acp-reconnect-scene.ts";
import { startedUnder } from "./_acp-reconnect-shells.ts";
import { waitUntil } from "./_acp-wait.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

/*
 * A call id `agy` uses again names a new invocation, and the launch recorded under that id is the earlier one's. The
 * later invocation's row is of no launch that can be told while its own has not been witnessed, on its connection and
 * after it: the earlier row ending, the connection being lost and the session being resumed by another translator
 * never make the earlier launch the later row's. Nor is an earlier row still shown the later launch's: once its id is
 * used again its record says that no launch may be looked up for it. A later invocation whose own launch was
 * witnessed under a name that is its alone is stopped as itself. Through the real sessions, drawers, hook, shims,
 * folders, leases and real shells: no command but the one a Stop is of is ever signalled. A later invocation that
 * `agy` names by the earlier launch's task is `acp-launch-reuse-names.service.integration.test.ts`.
 */

afterAll(endOwned);

const NOT_RECORDED = "State unknown: its launch was not recorded, so it could not be verified.";

/** What Desktop is answered when it asks whether the second use's row is in the background. */
async function backgroundingOf(scene: ReconnectScene, requestId: string): Promise<unknown> {
  const request = wireObject([
    ["subtype", "background_tasks"],
    ["tool_use_id", SECOND_USE],
  ]);
  return recordField(recordField(await scene.control(requestId, request), "response"), "response");
}

const UNIDENTIFIED = {
  subtype: "error",
  error:
    "stop_task: seatd-pipe could not identify this command's launch, so nothing was stopped; press Stop again to choose what happens to it",
};

test(
  "a call id used again never inherits the earlier launch: its Stop is refused live, after agy is lost and by the session that resumes it, and the earlier command runs on",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { shell, row } = await reusedWithEarlierShellAlive(scene, started);

        expect(errorOf(await scene.stop(row, "live"))).toEqual(UNIDENTIFIED);

        await lose(scene, witnessOf(scene));
        expect(errorOf(await scene.stop(row, "detached"))).toEqual(UNIDENTIFIED);
        expect(endsOf(scene, row)).toEqual([]);
        // The row is of a command no turn holds, whatever is known of its launch: Desktop is told so.
        expect(await backgroundingOf(scene, "background-detached")).toEqual({ backgrounded: true });

        // Another translator resumes the session and takes the folder over, with a session of its own. Desktop's
        // Stop of the row there is refused before that session has opened an `agy`, and after.
        const resumed = await scene.resumed();
        expect(errorOf(await resumed.stop(row, "resumed"))).toEqual(UNIDENTIFIED);
        resumed.say("go on");
        await waitUntil(() => saidOf(resumed, row).length > 0, "the resumed session to show the row");
        expect(saidOf(resumed, row)).toEqual([NOT_RECORDED]);
        expect(shownTimes(resumed, row)).toBe(1);
        expect(errorOf(await resumed.stop(row, "resumed-open"))).toEqual(UNIDENTIFIED);
        expect(endsOf(resumed, row)).toEqual([]);
        expect(await backgroundingOf(resumed, "background-resumed")).toEqual({ backgrounded: true });

        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(shell.pid)).toBe(true);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test.each([
  { when: "on its own connection", isLost: false },
  { when: "after its agy is lost", isLost: true },
])(
  "a call id used again whose own launch was witnessed under its task's name is stopped as itself $when: the earlier command of that id runs on",
  async ({ isLost }) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const earlier = await reusedWithEarlierShellAlive(scene, started);
        const later = await laterUseLeftRunning(scene, started);
        if (isLost) {
          await lose(scene, witnessOf(scene));
        }

        const reply = await scene.stop(later.row, "stop-later");
        expect(recordField(reply, "response")).toMatchObject({ subtype: "success" });
        await later.shell.exited;
        expect(later.shell.signalCode).toBe("SIGTERM");
        expect(endsOf(scene, later.row).map((end) => end.status)).toEqual(["stopped"]);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(earlier.shell.pid)).toBe(true);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "an earlier use still shown when its call id is used again is recorded anew as a row no launch is looked up for: the launch then recorded under that id is never its, and is not signalled",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        await scene.begin("first");
        scene.agySays(commandRun(OPEN_CALL, COMMAND));
        await waitUntil(() => rowsShownFor(scene, OPEN_CALL).length === 1, "the first use's row");
        const witness = witnessOf(scene);
        const earlier = taskRowId(scene.emitted, OPEN_CALL);
        // No launch of the first use was witnessed yet: its row may still be told by its call's id, its alone.
        expect(await recordedLaunchOf(witness, earlier)).toBe("pending");

        // The turn is interrupted under the call, whose row stays shown; `agy` then uses the id again.
        await turnCancelled(scene);
        await scene.begin("second");
        scene.agySays(commandRun(OPEN_CALL, COMMAND));
        await waitUntil(() => rowsShownFor(scene, SECOND_USE).length === 1, "the second use's row");
        expect(await recordedLaunchOf(witness, earlier)).toBe("unnamed");

        // The one launch recorded under the id is now witnessed. It is the second use's, by a real shell.
        const line = await commandAllowedBySession(witness, commandCall(OPEN_CALL, COMMAND, CONVERSATION));
        const shell = startedUnder(witness, started, { command: line });
        await waitReady(shell);
        await recorded(witness, OPEN_CALL);

        expect(errorOf(await scene.stop(earlier, "live"))).toEqual(UNIDENTIFIED);
        await lose(scene, witness);
        expect(errorOf(await scene.stop(earlier, "detached"))).toEqual(UNIDENTIFIED);
        expect(endsOf(scene, earlier)).toEqual([]);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(shell.pid)).toBe(true);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
