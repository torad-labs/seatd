import { expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { sinkOf } from "./pipe-process.adapter.ts";
import { ProgramEnded } from "./pipe-relay-framing.policy.ts";

/*
 * The program's input as the launcher writes to it. Whoever has a message says it went in when the write succeeds, so
 * a write that nothing can read any more has to fail, whether the program closed its input or ended.
 */

const LINE = new TextEncoder().encode("a message\n");
const MORE_THAN_A_PIPE = 1_000_000;
const LONG = new Uint8Array(MORE_THAN_A_PIPE);

/** Why a write failed. Not through `.rejects`, which can hang the run silently (oven-sh/bun#45365); remove when Bun > 1.4.5. */
async function failureOf(child: ReturnType<typeof program>, bytes: Uint8Array): Promise<unknown> {
  try {
    await sinkOf(child).write(bytes);
  } catch (error: unknown) {
    return error;
  }
}

function program(script: string): Bun.Subprocess<"pipe", "ignore", "ignore"> {
  return Bun.spawn({
    cmd: ["/bin/sh", "-c", script],
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
}

test.each(["exit 5", "kill -9 $$"])("a write to a program that has ended fails: %s", async (script) => {
  const child = program(script);
  await child.exited;

  expect(await failureOf(child, LINE)).toBeInstanceOf(ProgramEnded);
});

test.each([LINE, LONG])(
  "a write to a program that ended a moment ago, unseen, fails as one that ended",
  async (bytes) => {
    const child = program("exit 5");
    // Without a turn of the event loop, in which Bun would see it.
    while (hostProcesses()?.isExitedUnreaped?.(child.pid) !== true) {
      Bun.sleepSync(1);
    }
    expect(child.exitCode).toBeNull();

    expect(await failureOf(child, bytes)).toBeInstanceOf(ProgramEnded);
  },
);

test("a write to a program that closed its input and goes on fails as no ended one's does", async () => {
  const child = program("exec <&-; sleep 5");
  let failure: unknown;
  while (failure === undefined) {
    failure = await failureOf(child, LINE);
    await Bun.sleep(1);
  }
  child.kill();

  expect(failure).toMatchObject({ code: "EPIPE" });
});

test("a message its program ends in the middle of fails as one it missed", async () => {
  const child = program("head -c 1 > /dev/null; exit 5");
  expect(await failureOf(child, LONG)).toMatchObject({ code: "EPIPE" });
});

test("a write to a program that reads goes in, and its input can be ended", async () => {
  const child = program('read -r line; [ "$line" = "a message" ] && ! read -r more');
  const input = sinkOf(child);

  await input.write(LINE);
  await input.end();

  expect(await child.exited).toBe(0);
});
