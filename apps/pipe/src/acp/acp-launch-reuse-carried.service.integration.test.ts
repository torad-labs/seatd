import { afterAll, expect, test } from "bun:test";
import { CARRIED_TEST_MS, endsOf, lose, rowsShownFor } from "./_acp-carried-rows-scene.ts";
import { taskRowId } from "./_acp-fake.ts";
import { commandEnd, commandRun } from "./_acp-launch-session-scene.ts";
import {
  announcedCommand,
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
import { type Launched, startedUnder } from "./_acp-reconnect-shells.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField } from "./acp-json.policy.ts";

/*
 * A call id `agy` uses again names a new invocation, and the launch recorded under that id is the earlier one's. The
 * later invocation's row is of no launch that can be told while its own has not been witnessed, on its connection and
 * after it: the earlier row ending, the connection being lost and the session being resumed by another translator
 * never make the earlier launch the later row's. Through the real session, drawer, hook, shims, folders, leases and a
 * real shell: the earlier command is never signalled.
 */

afterAll(endOwned);

/** The face the second use of the call id is shown under. */
const SECOND_USE = `${OPEN_CALL}_r2`;
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 400;

/**
 * The first use of the call id is run by a real shell that outlives the end `agy` reports of it; the id is then used
 * again, for a command no hook has announced. Answers the first use's shell and the second use's row.
 */
async function reusedWithEarlierShellAlive(
  scene: ReconnectScene,
  started: End[],
): Promise<{ readonly shell: Launched; readonly row: string }> {
  await scene.leaveNextPromptOpen();
  scene.say("first");
  await waitUntil(() => rowsShownFor(scene, OPEN_CALL).length === 1, "the first use's row");
  const [witness] = scene.witnesses;
  if (witness === undefined) {
    throw new Error("the connection has no witness");
  }
  const earlier = taskRowId(scene.emitted, OPEN_CALL);
  const line = await announcedCommand(witness, commandCall(OPEN_CALL, COMMAND, CONVERSATION));
  const shell = startedUnder(witness, started, { command: line });
  await waitReady(shell);
  await recorded(witness, OPEN_CALL);
  await scene.agentSays(commandEnd(OPEN_CALL, "done"));
  await waitUntil(() => endsOf(scene, earlier).length === 1, "the first use's reported end");
  await scene.agentSays(commandRun(OPEN_CALL, COMMAND));
  await waitUntil(() => rowsShownFor(scene, SECOND_USE).length === 1, "the second use's row");
  return { shell, row: taskRowId(scene.emitted, SECOND_USE) };
}

function errorOf(reply: JsonRecord | undefined): unknown {
  const response = recordField(reply, "response");
  return { subtype: response?.subtype, error: response?.error };
}

const UNIDENTIFIED = {
  subtype: "error",
  error: "stop_task: seatd-pipe could not identify this command's launch, so nothing was stopped",
};

test(
  "a call id used again never inherits the earlier launch: its Stop is refused live, after agy is lost and after a resume, and the earlier command runs on",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { shell, row } = await reusedWithEarlierShellAlive(scene, started);
        const [witness] = scene.witnesses;
        if (witness === undefined) {
          throw new Error("the connection has no witness");
        }

        expect(errorOf(await scene.stop(row, "live"))).toEqual(UNIDENTIFIED);

        await lose(scene, witness);
        expect(errorOf(await scene.stop(row, "detached"))).toEqual(UNIDENTIFIED);
        expect(endsOf(scene, row)).toEqual([]);

        // Another translator resumes the session and takes the folder over: the row is still of no launch.
        const later = await scene.handedOver();
        expect(later.carried.rows().map((carried) => carried.rowId)).toEqual([row]);
        expect(await later.carried.stop(row)).toEqual({ outcome: "unidentified" });
        expect(later.carried.watch(row)).toBeUndefined();

        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(shell.pid)).toBe(true);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
