import { expect, test } from "bun:test";
import { PipeEventDecoder } from "@seatd/protocol/pipe-events";

import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";

const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const LINES = 20_000;
// The child waits to be told, prints more than a pipe holds, then stays until its stdin ends.
const PROGRAM = `printf ready; read go; seq 1 ${LINES}; cat >/dev/null`;
const INCOMPLETE_EXIT = 2;
const LAST_LINE = `${LINES}\n`;

function removeDir(path: string): void {
  Bun.spawnSync(["/bin/sh", "-c", 'rm -rf "$1"', "--", path]);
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

/**
 * The text a stream carries, as it arrives. `reaches` settles once the text ends with a line, or once the stream
 * ends without it, so a test waits on what the program has actually written rather than on a clock.
 */
function collectText(stream: ReadableStream<Uint8Array>): {
  reaches(line: string): Promise<void>;
  whole(): Promise<string>;
} {
  const text = new TextDecoder();
  let seen = "";
  let wanted = "";
  let reached: (() => void) | undefined;
  const whole = (async (): Promise<string> => {
    for await (const chunk of stream) {
      seen += text.decode(chunk, { stream: true });
      if (wanted !== "" && seen.endsWith(wanted)) {
        reached?.();
      }
    }
    return seen;
  })();
  return {
    reaches: async (line: string): Promise<void> => {
      wanted = line;
      if (seen.endsWith(line)) {
        return;
      }
      await Promise.race([
        whole,
        new Promise<void>((resolve) => {
          reached = resolve;
        }),
      ]);
    },
    whole: (): Promise<string> => whole,
  };
}

function createEventCollector(): {
  take(chunk: Uint8Array): void;
  printed(): string;
  failure(): unknown;
  finish(): ReturnType<PipeEventDecoder["finish"]>;
} {
  const decoder = new PipeEventDecoder();
  const text = new TextDecoder();
  let out = "";
  let firstFailure: unknown;
  return {
    take(chunk: Uint8Array): void {
      const pushed = decoder.push(chunk);
      firstFailure ??= pushed.failure;
      for (const event of pushed.events) {
        if (event.kind === "data" && event.stream === "stdout") {
          out += text.decode(Uint8Array.fromBase64(event.base64), { stream: true });
        }
      }
    },
    printed: (): string => out,
    failure: (): unknown => firstFailure,
    finish: (): ReturnType<PipeEventDecoder["finish"]> => decoder.finish(),
  };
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
    const forwarded = collectText(launcher.stdout);
    const observer = Bun.spawn([process.execPath, ENTRY, "--subscribe", path], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    try {
      const collected = createEventCollector();
      let isEnded = false;
      collected.take(await firstChunk(observer.stdout));
      launcher.stdin.write("go\n");
      await launcher.stdin.flush();
      // Read nothing from the subscriber until the child has printed its last line. By then the subscriber holds
      // more than a pipe takes with nobody reading it, so its own writes have backed up: the state under test,
      // reached on the program's own evidence rather than after a pause long enough to assume it.
      await forwarded.reaches(LAST_LINE);
      // The child ends only once the reader has caught up, so the launcher's close is not what cuts it.
      for await (const chunk of observer.stdout) {
        collected.take(chunk);
        if (!isEnded && collected.printed().endsWith(LAST_LINE)) {
          isEnded = true;
          await launcher.stdin.end();
        }
      }
      if (!isEnded) {
        // The reader was cut before the last line: let the child go, so the assertions say so and not a timeout.
        await launcher.stdin.end();
      }
      expect(collected.failure()).toBeUndefined();
      expect(await observer.exited).toBe(0);
      expect(await launcher.exited).toBe(0);
      expect(collected.finish()).toMatchObject({
        isClosed: true,
        hasIncompleteStream: false,
        omittedPrefixCount: 0,
      });
      expect(collected.printed()).toBe(`ready${await forwarded.whole()}`);
      expect(collected.printed().endsWith(LAST_LINE)).toBe(true);
    } finally {
      observer.kill();
    }
  } finally {
    launcher.kill();
    removeDir(path);
  }
});

test("a subscriber whose stderr is closed keeps its verdict exit code when it has notes to print", async () => {
  const path = `${await realPathOf("/tmp")}/pipe-closed-err-${crypto.randomUUID()}`;
  const env: Record<string, string> = {};
  env.PATH = "/usr/bin:/bin";
  const launcher = Bun.spawn(
    [
      process.execPath,
      ENTRY,
      "--root",
      `${path}-absent`,
      "--events",
      path,
      "--",
      "/bin/sh",
      "-c",
      "printf ready; read go || :",
    ],
    { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" },
  );
  try {
    // Wait until the child has printed so the subscriber has connected before we kill the launcher.
    await firstChunk(launcher.stdout);
    const observer = Bun.spawn(
      ["/bin/sh", "-c", 'exec "$0" "$@" 2>&-', process.execPath, ENTRY, "--subscribe", path],
      { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
    );
    try {
      await firstChunk(observer.stdout);
      const draining = Array.fromAsync(observer.stdout);
      // Kill the launcher without closing the event stream, so the subscriber has a note to print and exits 2.
      launcher.kill("SIGKILL");
      await launcher.exited;
      await draining;
      expect(await observer.exited).toBe(INCOMPLETE_EXIT);
    } finally {
      observer.kill();
    }
  } finally {
    launcher.kill();
    removeDir(path);
  }
});
