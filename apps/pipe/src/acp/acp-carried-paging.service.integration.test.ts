import { afterAll, expect, test } from "bun:test";
import { CARRIED_TEST_MS, listedNow, lose, lostWithCommand, TASK } from "./_acp-carried-rows-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene, type ReconnectScene } from "./_acp-reconnect-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

/*
 * How the rows of one large folder are shown on the connection that opens after theirs was lost. They are read and
 * drawn a bounded batch at a time, and the event loop turns between two batches: whatever else waits on it, a control
 * of Desktop's among it, is served while rows are still to be read, and every row is shown in the end. What is
 * measured is turns of the event loop, never time: how many rows were newly shown between two turns of it. Through
 * the real session, witnesses, folders, leases, hook, shims and a real shell.
 */

afterAll(endOwned);

/** Many more rows than are read at once. */
const MANY_ROWS = 700;
/** The most rows that are read, and so drawn, before the event loop is let turn. */
const AT_ONCE = 64;
const ID_TAIL = 12;
const FILLER = "acp-task-00000000-0000-4000-9000-";

/** A row of a command no launch was witnessed for, as the session records one, by a number of its own. */
function fillerRow(index: number): string {
  return `${FILLER}${String(index).padStart(ID_TAIL, "0")}`;
}

/** How many of the folder's many rows Desktop was shown on the second connection so far. */
function shownSoFar(scene: ReconnectScene): number {
  return scene.emitted.filter(
    (line) =>
      line.subtype === "task_started" && typeof line.task_id === "string" && line.task_id.startsWith(FILLER),
  ).length;
}

/** While `body` runs, how many of the rows were newly shown between each two turns of the event loop. */
async function shownEachTurn(scene: ReconnectScene, body: () => Promise<void>): Promise<readonly number[]> {
  const shown: number[] = [];
  let before = shownSoFar(scene);
  let isOver = false;
  const turn = (): void => {
    const now = shownSoFar(scene);
    shown.push(now - before);
    before = now;
    if (!isOver) {
      setImmediate(turn);
    }
  };
  setImmediate(turn);
  try {
    await body();
  } finally {
    isOver = true;
  }
  return shown;
}

test(
  "the rows of one large folder are shown on the next connection a bounded batch at a time: a control of Desktop's is answered while rows are still to be read, and every row is shown in the end",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old } = await lostWithCommand(scene, started);
        for (let index = 0; index < MANY_ROWS; index += 1) {
          old.noteRow?.({
            rowId: fillerRow(index),
            toolUseId: `item-${index}`,
            launchName: `item-${index}`,
            launch: undefined,
            taskType: "local_bash",
            isBackgrounded: true,
            description: "another command",
          });
        }
        await lose(scene, old);
        // The reading is held where it reads the last of the rows: what was read before it is drawn by then.
        const last = scene.holdStateOf(fillerRow(MANY_ROWS - 1));

        const shown = await shownEachTurn(scene, async () => {
          scene.say("second");
          await last.found;
          expect(shownSoFar(scene)).toBeGreaterThan(0);
          expect(shownSoFar(scene)).toBeLessThan(MANY_ROWS);
          const asked = await scene.control(
            "background-1",
            wireObject([
              ["subtype", "background_tasks"],
              ["tool_use_id", TASK],
            ]),
          );
          expect(recordField(recordField(asked, "response"), "response")).toEqual({ backgrounded: true });
          expect(shownSoFar(scene)).toBeLessThan(MANY_ROWS);
          last.release();
          await waitUntil(() => shownSoFar(scene) === MANY_ROWS, "every row shown");
        });

        expect(Math.max(...shown)).toBeLessThanOrEqual(AT_ONCE);
        const listed = listedNow(scene);
        expect(listed).toContain(fillerRow(0));
        expect(listed).toContain(fillerRow(MANY_ROWS - 1));
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
