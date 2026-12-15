import { expect, test } from "bun:test";
import { readStreamWithDrain } from "./pipe-stream-drain.service.ts";

test("a consumer that fails closes the source, so a child still writing ends instead of blocking", async () => {
  // Far more than a pipe holds: with the read end left open, dd would block on its next write for good.
  const child = Bun.spawn(["/bin/dd", "if=/dev/zero", "bs=65536", "count=256"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  try {
    const pump = readStreamWithDrain(child.stdout, {
      onChunk: (): Promise<void> => Promise.reject(new Error("destination closed")),
    });
    await expect(pump).rejects.toThrow("destination closed");
    const code = await child.exited;
    expect(child.signalCode === "SIGPIPE" || code === 1).toBe(true);
  } finally {
    child.kill();
  }
});
