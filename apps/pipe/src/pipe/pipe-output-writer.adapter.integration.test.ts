import { afterAll, expect, test } from "bun:test";
import { decodeOutputFrameBytes } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Descriptor, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { ownGroup } from "../acp/_acp-launch-witness-scene.ts";
import { endOwned, ownFolder } from "../acp/_acp-owned-processes.ts";
import { openPipeJournalReader } from "../adapters/host-files/pipe-journal-reader.adapter.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";

/*
 * What a recorded program meets when the terminal or the pipe its launcher writes to has closed. Unrecorded, it holds
 * that terminal or pipe itself: a write to the closed terminal fails and the program goes on, and one to the closed
 * pipe ends it.
 */

afterAll(endOwned);

const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const SAYS = 'for i in 1 2 3; do echo "out $i"; echo "err $i" >&2; sleep 0.1; done; exit 7';
const SAID = { stdout: "out 1\nout 2\nout 3\n", stderr: "err 1\nerr 2\nerr 3\n" };
const EXIT = 7;
const HANGUP_EXIT = 129;
const SHORT_ID = 8;
/** Waits, in a shell, for the hang-up of the terminal it says `ready` on, and outlives it. */
const UNTIL_HUNG_UP = 'trap "hung=1" HUP; echo ready >&2; while [ -z "$hung" ]; do sleep 0.05; done; ';
const WAYS: readonly { readonly way: string; readonly options: readonly string[] }[] = [
  { way: "by default", options: [] },
  { way: "with --events", options: ["--events", "events"] },
  { way: "with --record", options: ["--record", "record"] },
];

/** A home of the test's own, with a path short enough for the launcher to keep its journals under it. */
async function ownHome(): Promise<string> {
  const home = `${await realPathOf("/tmp")}/hung-${crypto.randomUUID().slice(0, SHORT_ID)}`;
  ownFolder(home);
  return home;
}

function launcherIn(home: string, options: readonly string[], program: string): readonly string[] {
  const placed = options.map((option) => {
    if (option.startsWith("--")) {
      return option;
    }
    return `${home}/${option}`;
  });
  const launcher = [process.execPath, "--no-env-file", ENTRY, "--root", `${home}/absent`];
  return [...launcher, ...placed, "--", "/bin/sh", "-c", program];
}

function envOf(home: string): Record<string, string> {
  return Object.fromEntries([
    ["HOME", home],
    ["PATH", "/usr/bin:/bin"],
  ]);
}

/** Runs `argv` after `before`, both on a terminal that closes once `ready` is said on it, and answers the exit. */
async function hungUp(home: string, before: string, argv: readonly string[]): Promise<number> {
  const ready = Promise.withResolvers<void>();
  const decoder = new TextDecoder();
  let screen = "";
  const child = Bun.spawn(["/bin/sh", "-c", `${before}exec "$@"`, "sh", ...argv], {
    cwd: home,
    env: envOf(home),
    terminal: {
      cols: 200,
      rows: 24,
      data: (_terminal: Bun.Terminal, bytes: Uint8Array): void => {
        screen += decoder.decode(bytes, { stream: true });
        if (screen.includes("ready")) {
          ready.resolve();
        }
      },
    },
  });
  ownGroup(process, child);
  const early = child.exited.then((code) => {
    throw new Error(`the launcher ended with ${code} before the hang-up: ${screen}`);
  });
  await Promise.race([ready.promise, early]);
  child.terminal?.close();
  return await child.exited;
}

/** The one launch recorded in `home`. */
function recordIn(home: string): readonly PipeStreamV2Frame[] {
  const [journal, ...others] = [
    ...new Bun.Glob(".seatd-pipes/*/journal.ndjson").scanSync({ cwd: home, absolute: true, dot: true }),
  ];
  if (journal === undefined || others.length > 0) {
    throw new Error(`expected one journal under ${home}`);
  }
  return openPipeJournalReader(journal.slice(0, journal.lastIndexOf("/"))).reader.after(0);
}

function saidOn(frames: readonly PipeStreamV2Frame[], descriptor: PipeStreamV2Descriptor): string {
  const pieces = frames.flatMap((frame) => {
    if (frame.kind === "output" && frame.descriptor === descriptor) {
      return [decodeOutputFrameBytes(frame)];
    }
    return [];
  });
  return new TextDecoder().decode(Bun.concatArrayBuffers(pieces));
}

/** What the record says it lacks of the program's output. The closed terminal may be the launcher's stdin too. */
function outputGaps(frames: readonly PipeStreamV2Frame[]): readonly PipeStreamV2Frame[] {
  return frames.filter((frame) => frame.kind === "gap" && frame.stream !== "stdin");
}

for (const { way, options } of WAYS) {
  test(`a program recorded ${way} that outlives its terminal runs to its end, and all it says is recorded`, async () => {
    const home = await ownHome();

    expect(await hungUp(home, "", launcherIn(home, options, UNTIL_HUNG_UP + SAYS))).toBe(EXIT);

    const frames = recordIn(home);
    expect(saidOn(frames, "stdout")).toBe(SAID.stdout);
    expect(saidOn(frames, "stderr")).toBe(`ready\n${SAID.stderr}`);
    expect(outputGaps(frames)).toEqual([]);
    expect(frames.at(-1)).toMatchObject({ kind: "closed", code: EXIT, isSealed: true });
  });
}

test("a program whose launcher starts on a terminal that has already closed runs to its end", async () => {
  const home = await ownHome();

  expect(await hungUp(home, UNTIL_HUNG_UP, launcherIn(home, [], SAYS))).toBe(EXIT);

  const frames = recordIn(home);
  expect({ stdout: saidOn(frames, "stdout"), stderr: saidOn(frames, "stderr") }).toEqual(SAID);
  expect(outputGaps(frames)).toEqual([]);
});

test("a hang-up ends the program that does not outlive one, through its launcher", async () => {
  const home = await ownHome();
  const waits = "echo ready >&2; while :; do sleep 0.05; done";

  expect(await hungUp(home, "", launcherIn(home, [], waits))).toBe(HANGUP_EXIT);

  expect(recordIn(home).at(-1)).toMatchObject({ kind: "closed", code: HANGUP_EXIT });
});

for (const { closed, program } of [
  { closed: "stdout", program: "exec dd if=/dev/zero bs=65536 2>/dev/null" },
  { closed: "stderr", program: "exec dd if=/dev/zero bs=65536 >&2 2>/dev/null" },
] as const) {
  for (const { way, options } of WAYS) {
    // An endless writer: it ends only because the pipe it writes to closes, and goes on for good where one is read on.
    test(`a program recorded ${way} ends once nobody reads the pipe its ${closed} goes to`, async () => {
      const home = await ownHome();
      const launcher = Bun.spawn([...launcherIn(home, options, program)], {
        cwd: home,
        env: envOf(home),
        detached: true,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      ownGroup(process, launcher);

      await launcher[closed].cancel();

      expect(await launcher.exited).not.toBe(0);
      expect(outputGaps(recordIn(home))).toMatchObject([{ reason: "stream-incomplete", stream: closed }]);
    });
  }
}
