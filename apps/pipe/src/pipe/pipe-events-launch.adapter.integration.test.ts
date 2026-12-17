import { expect, test } from "bun:test";
import { PIPE_EVENT_CHUNK_BYTES, type PipeEvent, type PipeEventStream } from "@seatd/protocol/pipe-events";

import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { DEFAULT_DRAIN_GRACE_MS } from "./pipe-open-turn.service.ts";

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

const TICKS = 100;
const LONGEST_EXIT_MS = 15_000;
const INCOMPLETE_EXIT = 2;
// The program exits after a second and leaves a descendant writing to stderr four times a second
// for 25 s.
const TICKING_PROGRAM = `
printf ready
(i=0; while [ $i -lt ${TICKS} ]; do echo tick >&2; sleep 0.25; i=$((i + 1)); done) &
sleep 1
exit 0
`;

function launch(path: string, program: string): Bun.Subprocess<"ignore", "pipe", "pipe"> {
  const env: Record<string, string> = {};
  env.PATH = "/usr/bin:/bin";
  const argv = [
    process.execPath,
    ENTRY,
    "--root",
    `${path}-absent`,
    "--events",
    path,
    "--",
    "/bin/sh",
    "-c",
    program,
  ];
  return Bun.spawn(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
}

test("a descendant that keeps writing to stderr cannot hold the launcher, and the cut is reported", async () => {
  const path = `${await realPathOf("/tmp")}/pipe-tick-${crypto.randomUUID()}`;
  const started = performance.now();
  const launcher = launch(path, TICKING_PROGRAM);
  await firstChunk(launcher.stdout);
  const observer = Bun.spawn([process.execPath, ENTRY, "--subscribe", path], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  try {
    const prefix = await firstChunk(observer.stdout);
    const tail = Array.fromAsync(observer.stdout);
    const stderr = new Response(launcher.stderr).text();
    expect(await launcher.exited).toBe(0);
    // Well before the descendant is done: the launcher stopped following it, it did not wait it out.
    expect(performance.now() - started).toBeLessThan(LONGEST_EXIT_MS);
    expect(await stderr).toContain("tick");
    expect(await observer.exited).toBe(INCOMPLETE_EXIT);
    const events: PipeEvent[] = new TextDecoder()
      .decode(Bun.concatArrayBuffers([prefix, ...(await tail)]))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events).toContainEqual(
      expect.objectContaining({ kind: "incomplete", child: 1, stream: "stderr" }),
    );
  } finally {
    observer.kill();
    launcher.kill();
  }
});

const FLOOD_BYTES = 100_000_000;
const FLOOD_PROGRAM = `(head -c ${FLOOD_BYTES} /dev/zero >&2) & exit 0`;

test("a descendant that floods stderr is cut off, not followed to its end", async () => {
  const path = `${await realPathOf("/tmp")}/pipe-flood-${crypto.randomUUID()}`;
  const launcher = launch(path, FLOOD_PROGRAM);
  try {
    const stderr = await new Response(launcher.stderr).bytes();
    expect(await launcher.exited).toBe(0);
    expect(stderr.byteLength).toBeLessThan(FLOOD_BYTES);
  } finally {
    launcher.kill();
  }
});

const CHUNK_BYTES = 512;
const MS_PER_SECOND = 1000;
const SEE_DEATH_MS = 500;
// Past the launcher's grace for a silent stream, with room for the launcher to see the child die.
const LATE_SECONDS: number = (DEFAULT_DRAIN_GRACE_MS + SEE_DEATH_MS) / MS_PER_SECOND;
// Bun drains a child's stdout as it arrives, so the caller that reads late has to be another process.
// It reads nothing until the child has filled the pipes and left, then waits out the launcher's grace.
function lateReader(done: string): string {
  return `"$0" "$@" | (while [ ! -e "${done}" ]; do sleep 0.05; done; sleep ${LATE_SECONDS}; cat)`;
}
/** Fills every pipe between the child and a caller that is not reading, counting whole chunks in
 * `count`, then exits while the last of them still wait in the child's own pipe. One chunk is at
 * most PIPE_BUF, so a write is whole or absent. Its last act, just before it exits, is to create `done`. */
function fillProgram(count: string, done: string): string {
  return `
(
  trap 'stop=1' USR1
  n=0
  while [ -z "$stop" ] && printf '%0${CHUNK_BYTES}d' 0; do n=$((n + 1)); echo "$n" > "${count}"; done
) 2>/dev/null &
w=$!
prev=
while :; do
  sleep 0.3
  cur=$(cat "${count}" 2>/dev/null)
  if [ -n "$cur" ] && [ "$cur" = "$prev" ]; then break; fi
  prev=$cur
done
kill -USR1 "$w"; sleep 0.2; kill "$w" 2>/dev/null; wait "$w" 2>/dev/null
: > "${done}"
exit 0
`;
}

test("a caller that reads late receives every byte the child wrote before it exited", async () => {
  const path = `${await realPathOf("/tmp")}/pipe-late-${crypto.randomUUID()}`;
  const count = Bun.file(`${path}-count`);
  const doneAt = `${path}-done`;
  const done = Bun.file(doneAt);
  const env: Record<string, string> = {};
  env.PATH = "/usr/bin:/bin";
  const launcher = Bun.spawn(
    [
      "/bin/sh",
      "-c",
      lateReader(doneAt),
      process.execPath,
      ENTRY,
      "--root",
      `${path}-absent`,
      "--events",
      path,
      "--",
      "/bin/sh",
      "-c",
      fillProgram(`${path}-count`, doneAt),
    ],
    { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  );
  try {
    const stdout = await new Response(launcher.stdout).bytes();
    expect(await launcher.exited).toBe(0);
    const chunks = Number(await count.text());
    expect(chunks).toBePositive();
    expect(stdout.byteLength).toBe(chunks * CHUNK_BYTES);
  } finally {
    launcher.kill();
    for (const file of [count, done]) {
      if (await file.exists()) {
        await file.delete();
      }
    }
  }
});

const STDERR_BYTES = 2_000_000;
const LATER_WAIT_MS = 10_000;
// The caller's stderr reader reads nothing until the mark exists, then counts the child's bytes, which are
// all NUL, apart from the launcher's own notes. Stdout goes straight to the test.
const STDERR_HELD =
  '{ "$0" "$@" 2>&1 1>&3 3>&- | (while [ ! -e "$MARK" ]; do sleep 0.1; done; tr -cd "\\000" | wc -c > "$MARK.count") 3>&-; } 3>&1';
// More stderr than every pipe on the way can hold, then a line on stdout a second later.
const NOISY_PROGRAM = `head -c ${STDERR_BYTES} /dev/zero >&2 & printf ready; sleep 1; printf later; wait`;

async function readUntil(stream: ReadableStream<Uint8Array>, wanted: string): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (!text.includes(wanted)) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      text += decoder.decode(next.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return text;
}

test("a caller that is slow to read stderr still receives stdout, and then exactly the child's stderr", async () => {
  const path = `${await realPathOf("/tmp")}/pipe-held-${crypto.randomUUID()}`;
  const mark = `${path}-mark`;
  const env: Record<string, string> = {};
  env.PATH = "/usr/bin:/bin";
  env.MARK = mark;
  const launcher = Bun.spawn(
    [
      "/bin/sh",
      "-c",
      STDERR_HELD,
      process.execPath,
      ENTRY,
      "--root",
      `${path}-absent`,
      "--events",
      path,
      "--",
      "/bin/sh",
      "-c",
      NOISY_PROGRAM,
    ],
    { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  );
  try {
    const seen = await Promise.race([
      readUntil(launcher.stdout, "later"),
      Bun.sleep(LATER_WAIT_MS).then(() => ""),
    ]);
    expect(seen).toContain("later");
    await Bun.write(mark, "");
    expect(await launcher.exited).toBe(0);
    expect(Number((await Bun.file(`${mark}.count`).text()).trim())).toBe(STDERR_BYTES);
  } finally {
    await Bun.write(mark, "");
    launcher.kill();
    await Bun.file(mark).delete();
    if (await Bun.file(`${mark}.count`).exists()) {
      await Bun.file(`${mark}.count`).delete();
    }
  }
});
