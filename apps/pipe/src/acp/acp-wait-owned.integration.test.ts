import { expect, test } from "bun:test";

/*
 * What a wait leaves behind when the runner gives up on its test, in a file that never says how it ends. Bun moves on
 * from a test that outlasts its timeout and never runs its `finally`, and offers no hook a helper can register from
 * inside a concurrent test, so a wait is owned by the test file that was running: once another file runs, it stops
 * looking, throws into the scene's own cleanup, and the processes the scene registered are ended.
 *
 * A test that times out fails its run, so each case runs in a `bun test` of its own, in a folder of its own, as the
 * check runs the suite (the files in one process, their tests together): the first file's test times out inside a wait
 * with a process of its own, and the next file asserts what is left. A passing test that leaves a wait nobody awaits
 * fails the run too, and the failure names the wait and the file it began in. None of the files mentions how a wait
 * ends.
 */

const HERE: string = import.meta.dir;
/** The first file's test timeout, which it outlasts on purpose. */
const GIVEN_UP_AFTER_MS = 200;
/** After the first file ends (about 400 ms in) and before the second looks last, so a note not cleared would be said. */
const NOTE_AFTER_MS = 700;
/** Long enough for a poll loop left running to look hundreds of times. */
const LOOKS_WINDOW_MS = 500;
/** Past the first file's timeout. */
const SIBLING_MS = 400;

const STATE = `
export const left: {
  child?: Bun.Subprocess;
  looks: number;
  said: string[];
  unwound: PromiseWithResolvers<void>;
} = {
  looks: 0,
  said: [],
  unwound: Promise.withResolvers<void>(),
};
`;

const TIMES_OUT = `
import { test } from "bun:test";
import { ownChild } from "${HERE}/_acp-owned-processes.ts";
import { waitUntil } from "${HERE}/_acp-wait.ts";
import { left } from "./state.ts";

test("a wait in a test the runner gives up on, with a process the scene started", async () => {
  // Detached, so that no process is ended by Bun: the process is ended by the owner, or by no one.
  const child = Bun.spawn({ cmd: ["sleep", "60"], stdout: "ignore", stderr: "ignore", detached: true });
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

// Another test of the file runs beside the first as the suite's integration tests do, so Bun ends no process of the
// one that timed out.
test("a test beside it", async () => {
  await Bun.sleep(${SIBLING_MS});
});
`;

const LEAVES_A_WAIT = `
import { expect, test } from "bun:test";
import { waitUntil } from "${HERE}/_acp-wait.ts";

test("a passing test that leaves a wait nobody awaits", () => {
  waitUntil(() => false, "a thing nobody awaits");
  expect(1).toBe(1);
});
`;

const NEXT_FILE = `
import { expect, test } from "bun:test";

test("the next file", async () => {
  await Bun.sleep(${LOOKS_WINDOW_MS});
  expect(1).toBe(1);
});
`;

const CHECKS = `
import { expect, test } from "bun:test";
import { left } from "./state.ts";

test("in the next file, the waits stopped, the process is gone and no note comes", async () => {
  await left.unwound.promise;
  await left.child?.exited;
  expect(left.child?.signalCode).not.toBeNull();
  const looksAtTheEnd = left.looks;
  await Bun.sleep(${LOOKS_WINDOW_MS});
  expect(left.looks).toBe(looksAtTheEnd);
  expect(left.said).toEqual([]);
});
`;

/** What a person reads of a wait a passing test left: what it waited for, and the file it began in. */
const LEFT_WAIT_NAMED =
  /the test ended while it waited for a thing nobody awaits \(started in [^)]*a-leaves-a-wait\.test\.ts\)/u;
const FIRST = "a wait in a test the runner gives up on, with a process the scene started";
const LAST = "in the next file, the waits stopped, the process is gone and no note comes";

/** Runs `bun test` over `files`, which are written into a folder of their own, and reports what it printed. */
async function ranOver(files: Readonly<Record<string, string>>): Promise<string> {
  const folder = (await Bun.$`mktemp -d /tmp/acpw.XXXXXX`.quiet().text()).trim();
  try {
    // The integration tests of the suite run together (bunfig.toml); these do as well, so Bun names none of them as
    // the one that ended.
    await Bun.write(`${folder}/bunfig.toml`, '[test]\nconcurrentTestGlob = "**/*.test.ts"\n');
    const names = Object.keys(files);
    await Promise.all(names.map((name) => Bun.write(`${folder}/${name}`, files[name] ?? "")));
    const run = Bun.spawn({
      cmd: [
        Bun.argv[0] ?? "bun",
        "test",
        "--parallel=1",
        "--no-isolate",
        "--timeout=30000",
        ...names.filter((name) => name.endsWith(".test.ts")),
      ],
      cwd: folder,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
      run.exited,
    ]);
    return `${out}\n${err}`;
  } finally {
    await Bun.$`rm -rf ${folder}`.quiet();
  }
}

test("a wait a test left when the runner gave up stops, and its process ends, once another file runs, whatever the files say", async () => {
  const report = await ranOver({
    "state.ts": STATE,
    "a-times-out.test.ts": TIMES_OUT,
    "b-checks.test.ts": CHECKS,
  });
  expect(report).toContain(`(fail) ${FIRST}`);
  expect(report).toContain(`(pass) ${LAST}`);
  expect(report).not.toContain("dangling process");
});

test("a passing test that leaves a wait nobody awaits fails the run, naming the wait and the file it began in", async () => {
  const report = await ranOver({ "a-leaves-a-wait.test.ts": LEAVES_A_WAIT, "b-next.test.ts": NEXT_FILE });
  expect(report).toMatch(LEFT_WAIT_NAMED);
});
