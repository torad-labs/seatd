import { afterAll, expect, test } from "bun:test";
import {
  CARRIED_TEST_MS,
  endsOf,
  leftRunning,
  listedNow,
  lose,
  lostWithCommand,
  reopened,
  saidOf,
  TASK,
} from "./_acp-carried-rows-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { CONVERSATION, inReconnectScene, type ReconnectScene } from "./_acp-reconnect-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { isJsonRecord, wireObject } from "./acp-json.policy.ts";

/*
 * What `agy` writes of a task name two commands bear: one an earlier connection started, whose row is carried, and
 * one the connection that replaced it started since (`acp-wakeup-quarantine.service.ts`). A `[Message]` gives the
 * name and nothing of which command it speaks of, so it is neither's: it ends no row, draws on none, is kept for
 * none, and begins no turn of `agy`'s own. That holds while both commands run, at rest as in a turn, and after the
 * old command's row is gone, when what it left in the transcript can still be read. The session, the witnesses, the
 * hook, the shims and the shells are real; the transcript's reader is the edge.
 */

afterAll(endOwned);

/** How long what a step would have drawn is given to be drawn, before it is said that it drew nothing. */
const DRAWN_MS = 200;

/** The old command's end, as `agy` wrote it of the task's name. */
const OLD_BANNER: WakeupTranscriptStep = {
  kind: "wakeup_message",
  sender: TASK,
  taskId: TASK,
  status: "failed",
  summary: "exit 1",
};
const OLD_NUDGE = "Background command is still running after 600s";
/** What `agy` wrote of the old command while it ran. */
const OLD_PROGRESS: WakeupTranscriptStep = {
  kind: "wakeup_message",
  sender: TASK,
  taskId: TASK,
  status: "running",
  summary: OLD_NUDGE,
};
/** A task name no command of either connection bears. */
const STRANGER = `${CONVERSATION}/task-999`;

interface Running {
  readonly row: string;
  readonly pid: number;
}

/** A command an earlier connection left running, and the replacement's own command under the very same task name. */
async function bothNamed(
  scene: ReconnectScene,
  started: End[],
): Promise<{ readonly old: Running; readonly next: Running }> {
  const lost = await lostWithCommand(scene, started);
  await lose(scene, lost.old);
  const witness = await reopened(scene);
  const later = await leftRunning(scene, { witness, started, rows: 2 });
  await waitUntil(() => listedNow(scene).includes(later.row), "the new task be listed");
  return { old: { row: lost.row, pid: lost.shell.pid }, next: { row: later.row, pid: later.shell.pid } };
}

const KIND = /kind=(?<kind>\S+)/u;

/** The steps set aside, as the log was told of each: its kind and what came of it. */
function setAside(scene: ReconnectScene): readonly string[] {
  return scene.logs
    .filter((line) => line.includes("an agy message changed no task") && line.includes("result=quarantined"))
    .map((line) => KIND.exec(line)?.groups?.kind ?? "");
}

/** How many times Desktop was told `agy` began working. */
function runs(scene: ReconnectScene): number {
  return scene.emitted.filter((line) => line.subtype === "session_state_changed" && line.state === "running")
    .length;
}

/** The replacement `agy` answers the prompt it had left open: the person's turn ends, and the session rests. */
async function endOpenTurn(scene: ReconnectScene): Promise<void> {
  const asked = (await scene.wire())
    .split("\n")
    .filter((line) => line.includes('"session/prompt"'))
    .at(-1);
  const request: unknown = JSON.parse(asked ?? "null");
  if (!isJsonRecord(request)) {
    throw new Error("the replacement was sent no prompt");
  }
  const results = scene.emitted.filter((line) => line.type === "result").length;
  const answer: JsonRecord = wireObject([
    ["jsonrpc", "2.0"],
    ["id", request.id],
    ["result", wireObject([["stopReason", "end_turn"]])],
  ]);
  await scene.agentSays(answer);
  await waitUntil(
    () => scene.emitted.filter((line) => line.type === "result").length > results,
    "the turn's end",
  );
  await waitUntil(
    () => scene.emitted.findLast((line) => line.subtype === "session_state_changed")?.state === "idle",
    "the session rest",
  );
}

test(
  "an old command's banner read after the replacement's command took the same task name is neither's: both commands run on, both rows stay listed, and nothing is told ended",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, next } = await bothNamed(scene, started);
        scene.transcriptSays(OLD_PROGRESS);
        scene.transcriptSays(OLD_BANNER);
        await Bun.sleep(DRAWN_MS);
        expect(setAside(scene)).toEqual(["progress", "exit:failed"]);
        expect(endsOf(scene, next.row)).toEqual([]);
        expect(endsOf(scene, old.row)).toEqual([]);
        expect(saidOf(scene, next.row)).not.toContain(OLD_NUDGE);
        expect(saidOf(scene, old.row)).not.toContain(OLD_NUDGE);
        expect(listedNow(scene)).toContain(next.row);
        expect(listedNow(scene)).toContain(old.row);
        expect(isProcessRunning(next.pid)).toBe(true);
        expect(isProcessRunning(old.pid)).toBe(true);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "read while the session rests, the banner of a name two commands bear begins no turn of agy's own, and a message of another name still does",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, next } = await bothNamed(scene, started);
        await endOpenTurn(scene);
        const before = runs(scene);
        scene.transcriptSays(OLD_BANNER);
        await Bun.sleep(DRAWN_MS);
        expect(setAside(scene)).toEqual(["exit:failed"]);
        expect(runs(scene)).toBe(before);
        expect(endsOf(scene, next.row)).toEqual([]);
        expect(endsOf(scene, old.row)).toEqual([]);
        expect(listedNow(scene)).toContain(next.row);
        expect(listedNow(scene)).toContain(old.row);
        expect(isProcessRunning(next.pid)).toBe(true);
        expect(isProcessRunning(old.pid)).toBe(true);

        // The session was at rest, and a message that is this connection's to read wakes it as before.
        scene.transcriptSays({ ...OLD_PROGRESS, sender: STRANGER, taskId: STRANGER });
        await waitUntil(() => runs(scene) === before + 1, "agy's own turn begin");
        expect(endsOf(scene, next.row)).toEqual([]);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "the old command's banner read after its row is gone still ends nothing of the replacement's command of the same name",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, next } = await bothNamed(scene, started);
        // The old command is stopped, and its row is carried no longer.
        expect(await scene.stop(old.row)).toMatchObject({ response: { subtype: "success" } });
        await waitUntil(() => !listedNow(scene).includes(old.row), "the old row leave the list");
        expect(isProcessRunning(old.pid)).toBe(false);

        // What the old command left in the transcript is read only now.
        scene.transcriptSays(OLD_BANNER);
        await Bun.sleep(DRAWN_MS);
        expect(setAside(scene)).toEqual(["exit:failed"]);
        expect(endsOf(scene, next.row)).toEqual([]);
        expect(listedNow(scene)).toContain(next.row);
        expect(isProcessRunning(next.pid)).toBe(true);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "the banner of a command whose row was forgotten before the next agy opened is the old command's still: read after the replacement's command took the same task name, it ends nothing, and that command runs on with its row listed",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const lost = await lostWithCommand(scene, started);
        await lose(scene, lost.old);
        // With no agy open the old command is stopped and its row told its end: nothing is carried any more, and
        // no connection ever began while the row was.
        expect(await scene.stop(lost.row)).toMatchObject({ response: { subtype: "success" } });
        await waitUntil(() => endsOf(scene, lost.row).length === 1, "the old row be told its end");
        await waitUntil(() => !listedNow(scene).includes(lost.row), "the old row leave the list");
        expect(isProcessRunning(lost.shell.pid)).toBe(false);

        const witness = await reopened(scene);
        const next = await leftRunning(scene, { witness, started, rows: 2 });
        await waitUntil(() => listedNow(scene).includes(next.row), "the new task be listed");

        // What the old command left in the transcript is read only now, under the name the new command bears.
        scene.transcriptSays(OLD_PROGRESS);
        scene.transcriptSays(OLD_BANNER);
        await Bun.sleep(DRAWN_MS);
        expect(setAside(scene)).toEqual(["progress", "exit:failed"]);
        expect(endsOf(scene, next.row)).toEqual([]);
        expect(endsOf(scene, lost.row)).toHaveLength(1);
        expect(saidOf(scene, next.row)).not.toContain(OLD_NUDGE);
        expect(listedNow(scene)).toContain(next.row);
        expect(isProcessRunning(next.shell.pid)).toBe(true);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
