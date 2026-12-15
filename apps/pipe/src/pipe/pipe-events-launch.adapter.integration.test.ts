import { expect, test } from "bun:test";
import { PIPE_EVENT_CHUNK_BYTES, type PipeEvent, type PipeEventStream } from "@seatd/protocol/pipe-events";

import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";

const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const PROGRAM = 'printf "ready\\n"; cat; printf "error without newline" >&2; exit 7';
const EXIT = 7;

function collect(events: readonly PipeEvent[], stream: PipeEventStream): Uint8Array {
  const pieces = events.flatMap((event) => {
    if (event.kind === "data" && event.stream === stream) {
      return [Uint8Array.fromBase64(event.base64)];
    }
    return [];
  });
  return new Uint8Array(Bun.concatArrayBuffers(pieces));
}

async function firstChunk(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const first = await reader.read();
  reader.releaseLock();
  if (first.done) {
    throw new Error("stream ended before the first write");
  }
  return first.value;
}

test("a plain child retains its bytes, stderr and exit status without a daemon", async () => {
  const path = `${await realPathOf("/tmp")}/pipe-test-${crypto.randomUUID()}`;
  const env: Record<string, string> = {};
  env.PATH = "/usr/bin:/bin";
  const launcher = Bun.spawn(
    [process.execPath, ENTRY, "--root", `${path}-absent`, "--events", path, "--", "/bin/sh", "-c", PROGRAM],
    { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  try {
    const ready = await firstChunk(launcher.stdout);
    expect(new TextDecoder().decode(ready)).toBe("ready\n");
    const observer = Bun.spawn([process.execPath, ENTRY, "--subscribe", path], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    try {
      const prefix = await firstChunk(observer.stdout);
      const tail = Array.fromAsync(observer.stdout);
      const stdout = Array.fromAsync(launcher.stdout);
      const stderr = new Response(launcher.stderr).text();
      const payload = crypto.getRandomValues(new Uint8Array(PIPE_EVENT_CHUNK_BYTES * 2 + 1));
      launcher.stdin.write(payload);
      await launcher.stdin.end();
      expect(await launcher.exited).toBe(EXIT);
      expect(await observer.exited).toBe(0);
      const lines = new TextDecoder().decode(Bun.concatArrayBuffers([prefix, ...(await tail)]));
      const events: PipeEvent[] = lines
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(new Uint8Array(Bun.concatArrayBuffers(await stdout))).toEqual(payload);
      expect(await stderr).toEndWith("error without newline");
      expect(collect(events, "stdin")).toEqual(payload);
      expect(collect(events, "stdout")).toEqual(new Uint8Array(Bun.concatArrayBuffers([ready, payload])));
      expect(new TextDecoder().decode(collect(events, "stderr"))).toBe("error without newline");
      expect(events.at(-1)).toMatchObject({ kind: "closed", code: EXIT });
    } finally {
      observer.kill();
    }
  } finally {
    launcher.kill();
  }
});
