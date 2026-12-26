import { afterAll, expect, test } from "bun:test";
import { writePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { CARRIED_TEST_MS, endsOf, listedNow, lose, lostWithCommand } from "./_acp-carried-rows-scene.ts";
import { desktopWait } from "./_acp-desktop-wait.ts";
import { messagesGivenIn } from "./_acp-fake-agy-control.adapter.ts";
import { intentLeftIn } from "./_acp-launch-stops-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene, type ReconnectScene } from "./_acp-reconnect-scene.ts";
import { repliesTo, stopLine } from "./_acp-stop-connection-scene.ts";
import { listedRowsOf } from "./_acp-stop-frames.ts";
import { answerStopQuestion, openStopQuestion, saidBy, stopQuestionsIn } from "./_acp-stop-question.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * What the person is asked of a command that outlived its `agy`, with none open: the question is theirs to answer all
 * the same, and what they choose is done through the folder the command was launched from, or by the next `agy`.
 */

const ROW_OF_ANOTHER_BUILD = "acp-task-00000000-0000-4000-9000-000000000099";

afterAll(endOwned);

test(
  "with no agy open, a carried command that may have been signalled before is asked about, and ends as stopped by the signal the person chose",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);
        await intentLeftIn(old.dir);
        const reply = await scene.stop(row, "stop-1", { choice: "End it now" });
        expect(reply).toMatchObject({ response: { subtype: "success" } });
        expect(stopQuestionsIn(scene.emitted)).toHaveLength(1);
        await shell.exited;
        expect(shell.signalCode).toBe("SIGKILL");
        await waitUntil(() => endsOf(scene, row).length > 0, "the row's end");
        expect(endsOf(scene, row).map((end) => end.status)).toEqual(["stopped"]);
        expect(listedNow(scene)).not.toContain(row);
        // A Stop that comes late, once the row has ended, finds nothing and asks nothing.
        expect(await scene.stop(row, "stop-2")).toMatchObject({ response: { subtype: "error" } });
        expect(stopQuestionsIn(scene.emitted)).toHaveLength(1);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "with no agy open, a carried command that cannot be told apart is given to the next agy to end when the person chooses that, and nothing is signalled",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        const [token] = await Array.fromAsync(new Bun.Glob("*").scan({ cwd: `${old.dir}/launches` }));
        // A record of a build whose shells wrote no version: which process it names cannot be proven.
        await Bun.write(`${old.dir}/launches/${token}`, `${shell.pid} 1\n`);
        await lose(scene, old);
        const reply = await scene.stop(row, "stop-1", { choice: "Have Gemini end it" });
        expect(reply).toMatchObject({
          response: { subtype: "success" },
        });
        expect(saidBy(stopQuestionsIn(scene.emitted)[0]).choices).toEqual([
          "Have Gemini end it",
          "Leave it running",
        ]);
        const asked = async (): Promise<number> =>
          (await messagesGivenIn(scene.root)).filter(({ text }) =>
            text.includes("The user pressed Stop on a command left running in the background"),
          ).length;
        await waitUntil(async () => (await asked()) > 0, "the next agy asked to end it");
        expect(await asked()).toBe(1);
        expect(isProcessRunning(shell.pid)).toBe(true);
        expect(endsOf(scene, row)).toEqual([]);
        expect(listedNow(scene)).toContain(row);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test.each([
  { choice: "End it now", ends: ["stopped"] },
  { choice: "Leave it running", ends: [] },
])(
  "with no agy open, a person who takes longer than Desktop waits is still asked about a carried command, and '$choice' is done when they choose it",
  async ({ choice, ends }) => {
    const wait = desktopWait();
    const body = async (scene: ReconnectScene): Promise<void> => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);
        await intentLeftIn(old.dir);
        scene.send(stopLine("stop-1", row));
        await waitUntil(() => openStopQuestion(scene.emitted) !== undefined, "the question");
        expect(repliesTo(scene.emitted, "stop-1")).toEqual([]);
        wait.nearlyRunOut();
        expect(repliesTo(scene.emitted, "stop-1")).toMatchObject([{ response: { subtype: "success" } }]);
        // Desktop ends the row on success: it is listed again after the reply, and the person is still asked.
        const answeredAt = scene.emitted.findIndex((line) => repliesTo([line], "stop-1").length > 0);
        expect(listedRowsOf(scene.emitted.slice(answeredAt))).toContain(row);
        expect(openStopQuestion(scene.emitted)).toBeDefined();
        expect(isProcessRunning(shell.pid)).toBe(true);

        answerStopQuestion(scene, choice);
        await waitUntil(() => scene.logs.some((line) => line.includes("stop_task settled")), "the choice taken");
        const isLeft = ends.length === 0;
        expect(isProcessRunning(shell.pid)).toBe(isLeft);
        expect(endsOf(scene, row).map((end) => end.status)).toEqual(ends);
        expect(listedRowsOf(scene.emitted).includes(row)).toBe(isLeft);
        expect(repliesTo(scene.emitted, "stop-1")).toHaveLength(1);
      } finally {
        endEach(started);
      }
    };
    await inReconnectScene(body, { deps: { turnTimer: wait.timer } });
  },
  CARRIED_TEST_MS,
);

test(
  "a row recorded in a form this build does not read is asked about too, each time its Stop is pressed, and nothing is signalled",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell } = await lostWithCommand(scene, started);
        await lose(scene, old);
        writePrivateFileSync(
          `${old.dir}/rows/${ROW_OF_ANOTHER_BUILD}.json`,
          new TextEncoder().encode('{"version":99}\n'),
        );
        const asked = await scene.stop(ROW_OF_ANOTHER_BUILD, "stop-1", { choice: "Have Gemini end it" });
        expect(asked).toMatchObject({
          response: { subtype: "success" },
        });
        const left = await scene.stop(ROW_OF_ANOTHER_BUILD, "stop-2", { choice: "Leave it running" });
        expect(left).toMatchObject({
          response: { subtype: "success" },
        });
        expect(stopQuestionsIn(scene.emitted)).toHaveLength(2);
        expect(isProcessRunning(shell.pid)).toBe(true);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
