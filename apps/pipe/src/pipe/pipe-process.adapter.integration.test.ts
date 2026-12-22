import { expect, test } from "bun:test";
import { sinkOf } from "./pipe-process.adapter.ts";

/*
 * The program's input as the launcher writes to it. Whoever has a message says it went in when the write succeeds, so
 * a write that nothing can read any more has to fail, whether the program closed its input or ended.
 */

const LINE = new TextEncoder().encode("a message\n");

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

  // Not through `.rejects`, which can hang the run silently (oven-sh/bun#45365); remove when Bun > 1.4.5.
  const failure = await Promise.resolve(sinkOf(child).write(LINE)).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toMatchObject({ message: "the program has ended" });
});

test("a write to a program that reads goes in, and its input can be ended", async () => {
  const child = program('read -r line; [ "$line" = "a message" ] && ! read -r more');
  const input = sinkOf(child);

  await input.write(LINE);
  await input.end();

  expect(await child.exited).toBe(0);
});
