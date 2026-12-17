import { expect, test } from "bun:test";

/*
 * What a wait leaves behind when the runner gives up on its test. Bun moves on from a test that outlasts its timeout
 * and never runs its `finally`, so the wait, the process the scene started and the note it would print are owned: when
 * the owner ends (`afterEach` here, since these cases run one at a time, and Bun names no ended test among concurrent
 * ones) the wait stops looking and throws into the scene's own cleanup, the process is ended and the note never comes.
 *
 * A test that times out fails its run, so the case runs in a `bun test` of its own, in a folder with no configuration:
 * the real runner times out its first test, and the second test, which that run reports, asserts what was left.
 */

const HERE: string = import.meta.dir;
/** The first case's own timeout, which it outlasts on purpose. */
const GIVEN_UP_AFTER_MS = 200;
/** After the first case's end, so a note that was not cleared would have been said by the time the second looks. */
const NOTE_AFTER_MS = 300;
/** Long enough for a poll loop left running to look hundreds of times, and past the note. */
const LOOKS_WINDOW_MS = 500;

const TIMED_OUT = "a wait in a test the runner gives up on, with a process the scene started";
const AFTER = "after that test the scene unwound, the process is gone, nothing looks again and no note comes";

const CASE = `
import { afterEach, expect, test } from "bun:test";
import { endOwned, ownChild } from "${HERE}/_acp-owned-processes.ts";
import { waitUntil } from "${HERE}/_acp-wait.ts";

const left: {
  child?: Bun.Subprocess;
  looks: number;
  said: string[];
  unwound: PromiseWithResolvers<void>;
} = { looks: 0, said: [], unwound: Promise.withResolvers<void>() };

afterEach(endOwned);

test.serial(${JSON.stringify(TIMED_OUT)}, async () => {
  const child = Bun.spawn({ cmd: ["sleep", "60"], stdout: "ignore", stderr: "ignore" });
  ownChild(child);
  left.child = child;
  try {
    await waitUntil(() => { left.looks += 1; return false; }, "a thing that never comes", {
      noteAfterMs: ${NOTE_AFTER_MS},
      say: (line: string): void => { left.said.push(line); },
    });
  } finally {
    left.unwound.resolve();
  }
}, ${GIVEN_UP_AFTER_MS});

test.serial(${JSON.stringify(AFTER)}, async () => {
  await left.unwound.promise;
  await left.child?.exited;
  expect(left.child?.signalCode).not.toBeNull();
  const looksAtTheEnd = left.looks;
  await Bun.sleep(${LOOKS_WINDOW_MS});
  expect(left.looks).toBe(looksAtTheEnd);
  expect(left.said).toEqual([]);
});
`;

test("a test the runner gives up on inside a wait leaves no poll loop, no process and no note behind", async () => {
  const folder = (await Bun.$`mktemp -d /tmp/acpw.XXXXXX`.quiet().text()).trim();
  try {
    await Bun.write(`${folder}/owned.test.ts`, CASE);
    const run = Bun.spawn({
      cmd: [process.execPath, "test", "--timeout=30000", "owned.test.ts"],
      cwd: folder,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
      run.exited,
    ]);
    const report = `${out}\n${err}`;
    expect(report).toContain(`(fail) ${TIMED_OUT}`);
    expect(report).toContain(`(pass) ${AFTER}`);
    expect(report).toContain("the test ended while it waited for a thing that never comes");
  } finally {
    await Bun.$`rm -rf ${folder}`.quiet();
  }
});
