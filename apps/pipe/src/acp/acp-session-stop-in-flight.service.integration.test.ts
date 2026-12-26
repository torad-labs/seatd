import { afterAll, expect, test } from "bun:test";
import { CARRIED_TEST_MS, endsOf, listedNow, recordedRows, rowsShownFor } from "./_acp-carried-rows-scene.ts";
import { findControlReply, taskRowId } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { errorOf, openCallShown, witnessOf } from "./_acp-launch-reuse-scene.ts";
import { commandEnd, commandRun } from "./_acp-launch-session-scene.ts";
import {
  commandAllowedBySession,
  commandCall,
  heard,
  isProcessRunning,
  ownGroup,
  recorded,
} from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { CONVERSATION, inReconnectScene, type ReconnectScene } from "./_acp-reconnect-scene.ts";
import { type Launched, startedUnder } from "./_acp-reconnect-shells.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";

afterAll(endOwned);

const CALL = "call-c";
const STEP = 8;
const TASK = `${CONVERSATION}/task-${STEP}`;
const PENDING = { subtype: "error", error: expect.stringContaining("press Stop again to choose") };

interface Waiting {
  readonly scene: ReconnectScene;
  readonly body: string;
  readonly row: string;
  readonly shell: Launched;
  readonly reply: Promise<JsonRecord | undefined>;
  release(): Promise<void>;
}

// The shell acknowledges TERM, then stays alive until the test has seen the answer cross the Stop.
async function duringStop(check: (waiting: Waiting) => Promise<void>): Promise<void> {
  await inReconnectScene(async (scene) => {
    const started: End[] = [];
    try {
      await openCallShown(scene);
      const witness = witnessOf(scene);
      const go = `${scene.root}/release`;
      const body = `trap 'echo term' TERM; echo ready; while [ ! -e "${go}" ]; do sleep 0.02; done`;
      scene.agySays(commandRun(CALL, body));
      await waitUntil(() => rowsShownFor(scene, CALL).length === 1, "the foreground row");
      const row = taskRowId(scene.emitted, CALL);
      const command = await commandAllowedBySession(witness, {
        ...commandCall(CALL, body, CONVERSATION),
        stepIdx: STEP,
      });
      const shell = startedUnder(witness, started, { command });
      started.push(ownGroup(process, shell));
      const said = heard(shell);
      await said.until("ready");
      await recorded(witness, CALL);
      const reply = scene.stop(row, "click");
      await said.until("term");
      const release = async (): Promise<void> => {
        await Bun.write(go, "");
        await shell.exited;
      };
      await check({ scene, body, row, shell, reply, release });
    } finally {
      endEach(started);
    }
  });
}

async function reported(scene: ReconnectScene, status: "failed" | "cancelled"): Promise<void> {
  const before = scene.emitted.length;
  scene.agySays(updateOf({ sessionUpdate: "tool_call_update", toolCallId: CALL, status }));
  await waitUntil(() => scene.emitted.slice(before).some((line) => line.type === "user"), "the tool result");
}

test(
  "a failure during Stop's exit wait leaves the live command listed and stoppable until exit, then reads stopped",
  async () => {
    await duringStop(async ({ scene, row, shell, reply, release }) => {
      await reported(scene, "failed");
      expect(findControlReply(scene.emitted, "click")).toBeUndefined();
      expect(errorOf(await reply)).toEqual(PENDING);
      expect(isProcessRunning(shell.pid)).toBe(true);
      expect(endsOf(scene, row)).toEqual([]);
      expect(listedNow(scene)).toContain(row);
      expect(await recordedRows(witnessOf(scene))).toContain(row);
      expect(errorOf(await scene.stop(row, "again"))).toEqual(PENDING);
      await release();
      await waitUntil(() => endsOf(scene, row).length > 0, "the held failure");
      expect(endsOf(scene, row).map((end) => end.status)).toEqual(["stopped"]);
      expect(listedNow(scene)).not.toContain(row);
      expect(await recordedRows(witnessOf(scene))).not.toContain(row);
    });
  },
  CARRIED_TEST_MS,
);

test(
  "a cancellation reported during Stop's wait ends the row without a promise to keep listing it",
  async () => {
    await duringStop(async ({ scene, row, reply, release }) => {
      await reported(scene, "cancelled");
      expect(findControlReply(scene.emitted, "click")).toBeUndefined();
      expect(endsOf(scene, row).map((end) => end.status)).toEqual(["stopped"]);
      expect(errorOf(await reply)).toEqual({
        subtype: "error",
        error: expect.stringContaining("its exit was not seen"),
      });
      expect(errorOf(await reply)).not.toEqual(PENDING);
      expect(listedNow(scene)).not.toContain(row);
      await release();
    });
  },
  CARRIED_TEST_MS,
);

test.each([
  { when: "after pending", isDelayed: true, expected: PENDING },
  { when: "before the reply", isDelayed: false, expected: { subtype: "success", error: undefined } },
])(
  "a command backgrounded during Stop ends on its surviving task when exit comes $when",
  async ({ isDelayed, expected }) => {
    await duringStop(async ({ scene, body, row, reply, release }) => {
      const text = `Tool is running as a background task with task id: ${TASK}\nTask Description: ${body}`;
      scene.agySays(commandEnd(CALL, text));
      await waitUntil(() => rowsShownFor(scene, TASK).length === 1, "the background row");
      const task = taskRowId(scene.emitted, TASK);
      expect(findControlReply(scene.emitted, "click")).toBeUndefined();
      expect(endsOf(scene, row).map((end) => end.status)).toEqual(["completed"]);
      expect(listedNow(scene)).toContain(task);
      expect(endsOf(scene, task)).toEqual([]);
      if (isDelayed) {
        await reply;
        scene.agySays(commandRun(CALL, body));
        await waitUntil(() => rowsShownFor(scene, `${CALL}_r2`).length === 1, "the reused id's new row");
      }
      await release();
      expect(errorOf(await reply)).toEqual(expected);
      if (isDelayed) {
        await waitUntil(() => endsOf(scene, task).length > 0, "the surviving task's confirmed exit");
      }
      expect(endsOf(scene, task).map((end) => end.status)).toEqual(["stopped"]);
      expect(
        scene.emitted.filter(
          (line) => line.subtype === "task_notification" && line.tool_use_id === `${CALL}_r2`,
        ),
      ).toEqual([]);
      expect(endsOf(scene, row).map((end) => end.status)).toEqual(["completed"]);
      expect(listedNow(scene)).not.toContain(task);
      expect(await recordedRows(witnessOf(scene))).not.toContain(task);
    });
  },
  CARRIED_TEST_MS,
);
