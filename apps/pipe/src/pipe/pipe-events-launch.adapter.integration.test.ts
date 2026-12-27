import { afterAll, expect, test } from "bun:test";
import { PIPE_EVENT_CHUNK_BYTES, type PipeEvent, type PipeEventStream } from "@seatd/protocol/pipe-events";
import { endOwned } from "../acp/_acp-owned-processes.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import {
  LAUNCHER_LIMIT_MS,
  type LauncherScene,
  launcherScene,
  untilSeenToEnd,
} from "./_pipe-launcher-scene.adapter.ts";
import { ownStateHome } from "./_pipe-state-home.ts";

afterAll(endOwned);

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
  const state = ownStateHome();
  env.XDG_STATE_HOME = state.folder;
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
    state.remove();
  }
});

test(
  "what a caller sends once the program has ended leaves the observation of it complete",
  async () => {
    const scene = await launcherScene("late-input");
    const env: Record<string, string> = {};
    env.PATH = "/usr/bin:/bin";
    env.XDG_STATE_HOME = scene.stateHome;
    // A descendant holds the output open, so the launcher is still there when the caller goes on typing.
    const program = "echo ready; read -r go; echo $$; (sleep 1; echo last) & exit 0";
    const argv = [process.execPath, ENTRY, "--root", `${scene.folder}/absent`, "--events", scene.events];
    const launcher = scene.led(
      Bun.spawn([...argv, "--", "/bin/sh", "-c", program], {
        env,
        detached: true,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      }),
    );
    try {
      await firstChunk(launcher.stdout);
      const observer = scene.led(
        Bun.spawn([process.execPath, ENTRY, "--subscribe", scene.events], {
          detached: true,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "inherit",
        }),
      );
      await firstChunk(observer.stdout);
      launcher.stdin.write("go\n");
      const pid = Number(new TextDecoder().decode(await firstChunk(launcher.stdout)));
      await untilSeenToEnd(pid);
      launcher.stdin.write("typed after the end\n");
      await launcher.stdin.flush();
      const rest = Bun.concatArrayBuffers(await Array.fromAsync(launcher.stdout));
      expect(new TextDecoder().decode(rest)).toBe("last\n");
      expect(await launcher.exited).toBe(0);
      // An observation that is not complete ends 2.
      expect(await observer.exited).toBe(0);
    } finally {
      scene.end();
    }
  },
  LAUNCHER_LIMIT_MS,
);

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

function launch(scene: LauncherScene, program: string): Bun.Subprocess<"ignore", "pipe", "pipe"> {
  const env: Record<string, string> = {};
  env.PATH = "/usr/bin:/bin";
  env.XDG_STATE_HOME = scene.stateHome;
  const argv = [
    process.execPath,
    ENTRY,
    "--root",
    `${scene.folder}/absent`,
    "--events",
    scene.events,
    "--",
    "/bin/sh",
    "-c",
    program,
  ];
  return scene.led(Bun.spawn(argv, { env, detached: true, stdin: "ignore", stdout: "pipe", stderr: "pipe" }));
}

test(
  "a descendant that keeps writing to stderr cannot hold the launcher, and the cut is reported",
  async () => {
    const scene = await launcherScene("tick");
    const started = performance.now();
    const launcher = launch(scene, TICKING_PROGRAM);
    try {
      await firstChunk(launcher.stdout);
      const observer = scene.led(
        Bun.spawn([process.execPath, ENTRY, "--subscribe", scene.events], {
          detached: true,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
        }),
      );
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
      scene.end();
    }
  },
  LAUNCHER_LIMIT_MS,
);

const FLOOD_BYTES = 100_000_000;
// Start the flood only after the launcher reaps the child. Earlier bytes are not post-exit output.
const FLOOD_PROGRAM = `
mkfifo "$XDG_STATE_HOME/release" || exit 1
echo $$
(read -r go < "$XDG_STATE_HOME/release" && head -c ${FLOOD_BYTES} /dev/zero >&2) &
exit 0
`;

test("a descendant that floods stderr is cut off, not followed to its end", async () => {
  const scene = await launcherScene("flood");
  const launcher = launch(scene, FLOOD_PROGRAM);
  try {
    const pid = Number(new TextDecoder().decode(await firstChunk(launcher.stdout)));
    await untilSeenToEnd(pid);
    const release = Bun.spawn(["/bin/sh", "-c", 'echo go > "$1"', "release", `${scene.stateHome}/release`], {
      timeout: LAUNCHER_LIMIT_MS,
    });
    expect(await release.exited).toBe(0);
    const stderr = await new Response(launcher.stderr).bytes();
    expect(await launcher.exited).toBe(0);
    expect(stderr.byteLength).toBeGreaterThan(PIPE_EVENT_CHUNK_BYTES);
    expect(stderr.byteLength).toBeLessThan(FLOOD_BYTES);
  } finally {
    scene.end();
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
  const state = ownStateHome();
  env.XDG_STATE_HOME = state.folder;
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
    state.remove();
  }
});
