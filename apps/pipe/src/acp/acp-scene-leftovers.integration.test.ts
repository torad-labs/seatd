import { afterAll, test } from "bun:test";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned, waitFor } from "./_acp-owned-processes.ts";
import { type Ran, ranOver } from "./_acp-ran-over.ts";
import { type Ending, type Shape, sceneThat } from "./_acp-scene-leftovers-fixtures.ts";

/*
 * What a scene's command leaves running when the scene fails, or its test outlasts its timeout (Bun then moves on and
 * never runs the test's `finally`). A scene ends what it started: the shell, and the group the shell leads, whatever
 * of it still runs, whether the shell waits for the job it started, ended and left it, or is held unreaped by a
 * parent that never looks (`_acp-launch-witness-scene.ts`, `_acp-earlier-arrival-scene.ts`).
 *
 * Each case runs a `bun test` of its own over a file written into a folder of its own, as the check runs the suite,
 * whose one scene leaves a loop that ignores TERM running (or an agent that does, behind a real connection). The loop says its pid; the case waits for that process to
 * be gone, as the system says. The loop also runs only while a file of the case's exists, which the case removes last,
 * so that a loop the scene left is ended by the case, never left for good.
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

test.each(CASES)(
  "a scene that started $what and then $ending leaves no process of it running",
  async ({ shape, ending }) => {
    const root = (await Bun.$`mktemp -d /tmp/acps.XXXXXX`.quiet().text()).trim();
    await Bun.write(`${root}/keep`, "");
    try {
      const ran = await ranOver(
        { "a-scene.test.ts": sceneThat({ here: HERE, folder: root, shape, ending }) },
        ["--parallel=1", "--no-isolate"],
      );
      await Bun.$`rm -rf ${ran.folder}`.quiet();
      const loop = await loopSaid(root, ran);
      await waitFor(
        () => !isProcessRunning(loop),
        `the loop ${loop} the scene left to have ended`,
        () => false,
      );
    } finally {
      await Bun.$`rm -rf ${root}`.quiet();
    }
  },
);
