import { expect, test } from "bun:test";
import { PipeEventDecoder } from "@seatd/protocol/pipe-events";

import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";

const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const LINES = 20_000;
// The child waits to be told, prints more than a pipe holds, then stays until its stdin ends.
const PROGRAM = `printf ready; read go; seq 1 ${LINES}; cat >/dev/null`;
// The subscriber's reader passes on the first line, so the test knows the subscriber has joined, then reads
// nothing for long enough that the subscriber's own writes back up.
const SLOW_READER = `"$0" "$@" | (IFS= read -r line; printf '%s\\n' "$line"; sleep 3; cat)`;
const LAST_LINE = `${LINES}\n`;

async function firstChunk(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const first = await reader.read();
  reader.releaseLock();
  if (first.done) {
    throw new Error("stream ended before the first write");
  }
  return first.value;
}

test("a subscriber whose reader is slow prints every event once, in order", async () => {
  const path = `${await realPathOf("/tmp")}/pipe-slow-${crypto.randomUUID()}`;
  const env: Record<string, string> = {};
  env.PATH = "/usr/bin:/bin";
  const launcher = Bun.spawn(
    [process.execPath, ENTRY, "--root", `${path}-absent`, "--events", path, "--", "/bin/sh", "-c", PROGRAM],
    { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" },
  );
  try {
    await firstChunk(launcher.stdout);
    const forwarded = Array.fromAsync(launcher.stdout);
    const observer = Bun.spawn(["/bin/sh", "-c", SLOW_READER, process.execPath, ENTRY, "--subscribe", path], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    try {
      const decoder = new PipeEventDecoder();
      const text = new TextDecoder();
      let printed = "";
      let failure: unknown;
      let isEnded = false;
      const take = (chunk: Uint8Array): void => {
        const pushed = decoder.push(chunk);
        failure ??= pushed.failure;
        for (const event of pushed.events) {
          if (event.kind === "data" && event.stream === "stdout") {
            printed += text.decode(Uint8Array.fromBase64(event.base64), { stream: true });
          }
        }
      };
      take(await firstChunk(observer.stdout));
      launcher.stdin.write("go\n");
      await launcher.stdin.flush();
      // The child ends only once the reader has caught up, so the launcher's close is not what cuts it.
      for await (const chunk of observer.stdout) {
        take(chunk);
        if (!isEnded && printed.endsWith(LAST_LINE)) {
          isEnded = true;
          await launcher.stdin.end();
        }
      }
      if (!isEnded) {
        // The reader was cut before the last line: let the child go, so the assertions say so and not a timeout.
        await launcher.stdin.end();
      }
      expect(failure).toBeUndefined();
      expect(await launcher.exited).toBe(0);
      expect(decoder.finish()).toMatchObject({
        isClosed: true,
        hasIncompleteStream: false,
        omittedPrefixCount: 0,
      });
      expect(printed).toBe(`ready${text.decode(Bun.concatArrayBuffers(await forwarded))}`);
      expect(printed.endsWith(LAST_LINE)).toBe(true);
    } finally {
      observer.kill();
    }
  } finally {
    launcher.kill();
  }
});
