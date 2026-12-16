import { afterAll, expect, test } from "bun:test";
import {
  CARRIED_TEST_MS,
  endsOf,
  leftRunning,
  listedNow,
  lose,
  lostWithCommand,
  reopened,
  rowsShownFor,
  TASK,
} from "./_acp-carried-rows-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { COMMAND, inReconnectScene, OPEN_CALL } from "./_acp-reconnect-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * What `agy` writes in its transcript of a command an earlier connection started, read on the connection that
 * replaced it (`acp-wakeup-quarantine.service.ts`). The transcript goes on across connections, so the replacement
 * reads steps that name the old command's task. Nothing of the replacement is tied to that name, and the old
 * command's row is carried: the step is set aside. It does not release the one command the replacement happens to
 * have open, it opens no row, and an end it tells is not kept for the task that later bears the same name. The
 * session, the witnesses, the hook, the shims and the shells are real; the transcript's reader is the edge.
 */

afterAll(endOwned);

/** How long what a step would have drawn is given to be drawn, before it is said that it drew nothing. */
const DRAWN_MS = 200;

test(
  "an old command's steps reaching the connection that replaced it change nothing of the replacement's own command",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);
        const next = await reopened(scene);
        const shown = rowsShownFor(scene, OPEN_CALL).length;
        // The replacement's one open command is in the foreground, and nothing of it bears the old task's name.
        scene.transcriptSays({
          kind: "tool_result",
          status: "RUNNING",
          content: "",
          backgroundTaskId: TASK,
          backgroundDescription: COMMAND,
        });
        scene.transcriptSays({
          kind: "wakeup_message",
          sender: TASK,
          taskId: TASK,
          status: "failed",
          summary: "exit 1",
        });
        await Bun.sleep(DRAWN_MS);
        // No row was opened under the name, and the open command was not taken for the task.
        expect(rowsShownFor(scene, TASK)).toEqual([row, row]);
        expect(rowsShownFor(scene, OPEN_CALL)).toHaveLength(shown);
        expect(endsOf(scene, row)).toEqual([]);
        expect(listedNow(scene)).toContain(row);
        expect(isProcessRunning(shell.pid)).toBe(true);

        // The replacement's command becomes a task of the very same name: the end told of the old one is not its.
        const later = await leftRunning(scene, { witness: next, started, rows: 2 });
        await waitUntil(() => listedNow(scene).includes(later.row), "the new task be listed");
        await Bun.sleep(DRAWN_MS);
        expect(endsOf(scene, later.row)).toEqual([]);
        expect(listedNow(scene)).toContain(later.row);
        expect(listedNow(scene)).toContain(row);
        expect(isProcessRunning(later.shell.pid)).toBe(true);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
