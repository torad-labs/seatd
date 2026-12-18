import { expect, test } from "bun:test";
import { readStreamWithDrain } from "./pipe-stream-drain.service.ts";

const BLOCK_BYTES = 65_536;
const BLOCKS = 256;
const TOTAL_BYTES: number = BLOCK_BYTES * BLOCKS;

test("a consumer that fails closes the source, so a child still writing ends instead of blocking", async () => {
  // Far more than a pipe holds: with the read end left open, dd would block on its next write for good.
  const child = Bun.spawn(["/bin/dd", "if=/dev/zero", `bs=${BLOCK_BYTES}`, `count=${BLOCKS}`], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  try {
    let bytesSeen = 0;
    const pump = readStreamWithDrain(child.stdout, {
      onChunk: (chunk: Uint8Array): Promise<void> => {
        bytesSeen += chunk.byteLength;
        return Promise.reject(new Error("destination closed"));
      },
    });
    // Awaited plainly, not through `.rejects`, which can leave an exited child unreaped (oven-sh/bun#45365).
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
    const exitCode = await child.exited;
    const { signalCode } = child;
    // It was still writing when the source closed: the pump saw less than dd's whole output, and dd did not
    // end by reporting that it wrote every block.
    const wroteEverything = exitCode === 0 && signalCode === null;
    const outcome = {
      endedBeforeFinishing: bytesSeen < TOTAL_BYTES && !wroteEverything,
      bytesSeen,
      totalBytes: TOTAL_BYTES,
      exitCode,
      signalCode,
    };
    // Compared as an object so a failure prints the signal, the exit code and the bytes seen.
    expect(outcome).toMatchObject({ endedBeforeFinishing: true });
  } finally {
    child.kill();
  }
});
