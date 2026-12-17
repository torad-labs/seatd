import { afterAll, expect, test } from "bun:test";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned, ownFolder, waitFor } from "./_acp-owned-processes.ts";
import { type Ran, ranOver } from "./_acp-ran-over.ts";
import { type Ending, type Shape, sceneThat } from "./_acp-scene-leftovers-fixtures.ts";

/*
 * What a scene's command leaves running when the scene fails, or its test outlasts its timeout (Bun then moves on and
 * never runs the test's `finally`). A scene ends what it started: the shell, and the group the shell leads, whatever
 * of it still runs, whether the shell waits for the job it started, ended and left it, or is held unreaped by a
 * parent that never looks (`_acp-launch-witness-scene.ts`, `_acp-earlier-arrival-scene.ts`).
 *
 * Each case runs a `bun test` of its own over a file written into a folder of its own, as the check runs the suite,
 * whose one scene leaves a loop that ignores TERM running (or an agent that does, behind a real connection). The loop
 * says its pid. Once the run is over the case touches the loop's probe: a loop still running answers on its next round,
 * and one that was ended is gone, as the system says. The case fails by that assertion, and the folder and the loop
 * (which ends with the folder, and with the case's own process) are ended by the owner registry (`_acp-owned-processes.ts`)
 * whatever the case came to.
 */

afterAll(endOwned);

const HERE: string = import.meta.dir;
const SHAPES: readonly (readonly [Shape, string])[] = [
  ["waits", "a shell that waits for the job it left"],
  ["exited", "a shell that ended and left its job"],
  ["unreaped", "a shell its parent never reaps, that left its job"],
  ["agent", "an agent behind a connection that ignores its signal"],
];
const ENDINGS: readonly Ending[] = ["fails", "times out"];
const CASES = SHAPES.flatMap(([shape, what]) => ENDINGS.map((ending) => ({ shape, what, ending })));

/** The pid the loop said, or the inner run's whole account of itself when it said none. */
async function loopSaid(root: string, ran: Ran): Promise<number> {
  const said = Bun.file(`${root}/pid`);
  let text = "";
  if (await said.exists()) {
    text = (await said.text()).trim();
  }
  const loop = Number(text);
  if (!Number.isSafeInteger(loop) || loop <= 1) {
    throw new Error(
      `the loop said ${JSON.stringify(text)}, not its pid; the inner run exited ${ran.code}:\n${ran.report}`,
    );
  }
  return loop;
}

/** Whether the loop has answered the probe: it was still running when the scene's run was over. */
function hasAnswered(root: string): Promise<boolean> {
  return Bun.file(`${root}/answered`).exists();
}

test.each(CASES)(
  "a scene that started $what and then $ending leaves no process of it running",
  async ({ shape, ending }) => {
    // Registered as it is made: the file's scope removes it, and the loop with it, if the case is left suspended.
    const root = `/tmp/acps-${crypto.randomUUID()}`;
    const endRoot = ownFolder(root);
    await Bun.write(`${root}/keep`, "");
    try {
      const ran = await ranOver(
        { "a-scene.test.ts": sceneThat({ here: HERE, folder: root, runner: process.pid, shape, ending }) },
        ["--parallel=1", "--no-isolate"],
      );
      await Bun.$`rm -rf ${ran.folder}`.quiet();
      const loop = await loopSaid(root, ran);
      // The scene's run is over: a loop still running answers the probe on its next round, and one that was ended
      // never does. Either is an event; neither is waited for by the clock.
      await Bun.write(`${root}/probe`, "");
      await waitFor(
        async () => !isProcessRunning(loop) || (await hasAnswered(root)),
        `the loop ${loop} the scene left to have ended or answered`,
        () => false,
      );
      expect({ isRunning: isProcessRunning(loop), hasAnswered: await hasAnswered(root) }).toEqual({
        isRunning: false,
        hasAnswered: false,
      });
    } finally {
      endRoot();
    }
  },
);
