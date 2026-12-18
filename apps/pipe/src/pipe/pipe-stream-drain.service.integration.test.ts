import { expect, test } from "bun:test";
import { readStreamWithDrain } from "./pipe-stream-drain.service.ts";

test("a consumer that fails closes the source, so a child still writing ends instead of blocking", async () => {
  // An endless writer: with the read end left open it blocks on a full pipe for good, so it can only end because the
  // read end closed. A finite one could finish on its own if Bun read far enough ahead of the consumer.
  const child = Bun.spawn(["/bin/dd", "if=/dev/zero", "bs=65536"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  try {
    const pump = readStreamWithDrain(child.stdout, {
      onChunk: (): Promise<void> => Promise.reject(new Error("destination closed")),
    });
    // Not through `.rejects`, which can hang the run silently (oven-sh/bun#45365); remove when Bun > 1.4.5.
    const failure = await pump.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ message: expect.stringContaining("destination closed") });
    // Whether the child ended is the signal. If the source were left open, dd would block on a full pipe and
    // this never returns, so the test fails as a hang, at the limit the run sets (30 s under the check's
    // `--timeout`, Bun's 5 s for a bare `bun test`), which is what tells a hang from honest work. How the
    // end is encoded (EPIPE exit 1, SIGPIPE, or another status on a loaded macOS runner) is not the behaviour.
    await child.exited;
  } finally {
    child.kill();
  }
});
