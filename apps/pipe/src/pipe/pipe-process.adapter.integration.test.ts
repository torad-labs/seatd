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
/** What the system takes of a long write at once. */
const PART = 65_536;
const A = 97;
const B = 98;

/** Why a write failed. Not through `.rejects`, which can hang the run silently (oven-sh/bun#45365); remove when Bun > 1.4.5. */
async function failureOf(child: Parameters<typeof sinkOf>[0], bytes: Uint8Array): Promise<unknown> {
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

/** Waits for the program to end without a turn of the event loop, in which Bun would see it. */
function untilEndedUnseen(child: ReturnType<typeof program>): void {
  while (hostProcesses()?.isExitedUnreaped?.(child.pid) !== true) {
    Bun.sleepSync(1);
  }
}
test("a write after observed exit or signal fails as ProgramEnded", async () => {
  for (const script of ["exit 5", "kill -9 $$"]) {
    const child = program(script);
    await child.exited;
    expect(await failureOf(child, LINE), script).toBeInstanceOf(ProgramEnded);
  }
});

test("a write refused from its first byte detects an unseen exit regardless of message length", async () => {
  for (const bytes of [LINE, LONG]) {
    const child = program("exit 5");
    untilEndedUnseen(child);
    const label = `${bytes.length} bytes`;
    expect(child.exitCode, label).toBeNull();
    expect(await failureOf(child, bytes), label).toBeInstanceOf(ProgramEnded);
  }
});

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

test("a message its program ends in the middle of fails as one it missed, though the rest is refused at once", async () => {
  const child = program("exec head -c 1 > /dev/null");
  const { stdin, exited } = child;
  let isFirst = true;
  // A long write goes in in parts. Here the program reads of the first part and ends before the system is given more.
  const write = (bytes: Uint8Array): number | Promise<number> => {
    if (!isFirst) {
      return stdin.write(bytes);
    }
    isFirst = false;
    const part = stdin.write(bytes.subarray(0, PART));
    if (stdin.flush() instanceof Promise) {
      throw new Error("the first part did not go in at once");
    }
    untilEndedUnseen(child);
    if (bytes.length <= PART) {
      return part;
    }
    return stdin.write(bytes.subarray(PART));
  };
  const inParts = {
    exited,
    get exitCode(): number | null {
      return child.exitCode;
    },
    get signalCode(): Bun.Subprocess["signalCode"] {
      return child.signalCode;
    },
    stdin: {
      write,
      flush: (): number | Promise<number> => stdin.flush(),
      end: (): number | Promise<number> => stdin.end(),
    },
  };

  expect(await failureOf(inParts, LONG)).toMatchObject({ code: "EPIPE" });
});

test("long messages written at once go in one after the other, and are done once the program has read them", async () => {
  const child = Bun.spawn({
    // It reads nothing until its own first line is out, and says how the bytes came.
    cmd: ["/bin/sh", "-c", "sleep 0.2; echo reading; tr -s 'ab' | head -c 3"],
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const input = sinkOf(child);
  const said = new Response(child.stdout).text();
  const written = [LONG.slice().fill(A), LONG.slice().fill(B)].map((bytes) => input.write(bytes));
  let isDone = false;
  const all = Promise.all(written).then(() => {
    isDone = true;
  });
  await Bun.sleep(1);
  expect(isDone).toBe(false);
  await all;
  await input.end();

  expect(await said).toBe("reading\nab");
});

test("a write to a program that reads goes in, and its input can be ended", async () => {
  const child = program('read -r line; [ "$line" = "a message" ] && ! read -r more');
  const input = sinkOf(child);

  await input.write(LINE);
  await input.end();

  expect(await child.exited).toBe(0);
});
