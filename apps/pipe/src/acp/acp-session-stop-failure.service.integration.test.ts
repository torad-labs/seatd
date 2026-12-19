import { afterAll, expect, test } from "bun:test";
import { CARRIED_TEST_MS, endsOf, listedNow, recordedRows } from "./_acp-carried-rows-scene.ts";
import { updateEnvelope } from "./_acp-fake.ts";
import { errorOf, openCallShown, turnEnded, witnessOf } from "./_acp-launch-reuse-scene.ts";
import {
  announcedCommand,
  commandCall,
  isProcessRunning,
  recorded,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { CONVERSATION, inReconnectScene, OPEN_CALL, type ReconnectScene } from "./_acp-reconnect-scene.ts";
import { type Launched, startedUnder } from "./_acp-reconnect-shells.ts";
import { waitUntil } from "./_acp-wait.ts";

afterAll(endOwned);

const RESISTANT = "trap '' TERM; echo ready; exec sleep 60";
const PENDING = {
  subtype: "error",
  error:
    "stop_task: the command was sent SIGTERM and has not exited yet, so it stays listed until it ends; " +
    "seatd-pipe does not force it",
};
const PENDING_FOREGROUND = {
  subtype: "error",
  error:
    "stop_task: the command was sent SIGTERM and has not exited yet; " +
    "its end comes with the call's result, and seatd-pipe does not force it",
};

interface Pending {
  readonly scene: ReconnectScene;
  readonly row: string;
  readonly shell: Launched;
  readonly started: readonly End[];
  readonly reply: unknown;
}

async function reportedAfterStop(
  status: "failed" | "cancelled",
  check: (pending: Pending) => Promise<void>,
): Promise<void> {
  await inReconnectScene(async (scene) => {
    const started: End[] = [];
    try {
      const row = await openCallShown(scene);
      const witness = witnessOf(scene);
      const command = await announcedCommand(witness, commandCall(OPEN_CALL, RESISTANT, CONVERSATION));
      const shell = startedUnder(witness, started, { command });
      await waitReady(shell);
      await recorded(witness, OPEN_CALL);
      const reply = errorOf(await scene.stop(row, "initial"));

      const sent = scene.emitted.length;
      await scene.agentSays(
        updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId: OPEN_CALL, status }),
      );
      await waitUntil(
        () => scene.emitted.slice(sent).some((line) => line.type === "user"),
        "the tool result",
      );
      await check({ scene, row, shell, started, reply });
    } finally {
      endEach(started);
    }
  });
}

test(
  "a failed foreground call after a pending Stop stays listed and stoppable until its real group exits, then reads stopped",
  async () => {
    await reportedAfterStop("failed", async ({ scene, row, shell, started, reply }) => {
      expect(reply).toEqual(PENDING_FOREGROUND);
      await turnEnded(scene, "end_turn");
      expect(isProcessRunning(shell.pid)).toBe(true);
      expect(endsOf(scene, row)).toEqual([]);
      expect(listedNow(scene)).toContain(row);
      expect(await recordedRows(witnessOf(scene))).toContain(row);
      expect(errorOf(await scene.stop(row, "again"))).toEqual(PENDING);
      expect(isProcessRunning(shell.pid)).toBe(true);
      endEach(started);
      await shell.exited;
      await waitUntil(() => endsOf(scene, row).length > 0, "a confirmed exit");
      expect(endsOf(scene, row).map((end) => end.status)).toEqual(["stopped"]);
      expect(listedNow(scene)).not.toContain(row);
      expect(await recordedRows(witnessOf(scene))).not.toContain(row);
    });
  },
  CARRIED_TEST_MS,
);

test(
  "an explicit cancellation from agy confirms a pending Stop without waiting for the exit watch",
  async () => {
    await reportedAfterStop("cancelled", async ({ scene, row, shell, reply }) => {
      expect(reply).toEqual(PENDING_FOREGROUND);
      await waitUntil(() => endsOf(scene, row).length > 0, "the reported cancellation");
      expect(endsOf(scene, row).map((end) => end.status)).toEqual(["stopped"]);
      expect(await recordedRows(witnessOf(scene))).not.toContain(row);
      expect(isProcessRunning(shell.pid)).toBe(true);
    });
  },
  CARRIED_TEST_MS,
);
