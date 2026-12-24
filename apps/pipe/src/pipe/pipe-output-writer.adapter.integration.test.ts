import { afterAll, expect, test } from "bun:test";
import { decodeOutputFrameBytes } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Descriptor, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { ownGroup } from "../acp/_acp-launch-witness-scene.ts";
import { endOwned, ownFolder, waitFor } from "../acp/_acp-owned-processes.ts";
import { openPipeJournalReader } from "../adapters/host-files/pipe-journal-reader.adapter.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";

/*
 * What a recorded program meets when the terminal or the pipe its launcher writes to has closed. A program that
 * outlives its terminal runs to its end with all it says on record. One whose pipe nobody reads any more ends, as it
 * would without the launcher.
 */

afterAll(endOwned);

const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const SAYS = 'for i in 1 2 3; do echo "out $i"; echo "err $i" >&2; sleep 0.1; done; exit 7';
const SAID = { stdout: "out 1\nout 2\nout 3\n", stderr: "err 1\nerr 2\nerr 3\n" };
const EXIT = 7;
const HANGUP_EXIT = 129;
const SHORT_ID = 8;
/** Outlives, in a shell, the hang-up of the terminal it says `ready` on, and waits until the test says it is over. */
const UNTIL_CLOSED = 'trap "" HUP; echo ready >&2; while [ ! -e closed ]; do sleep 0.05; done; ';
/**
 * Who leads the terminal's session. A shell does in a terminal window, and ends with the hang-up. macOS then takes the
 * terminal away from what still holds it, which it does not do while the leader lives.
 */
const LEADERS = ["launcher", "shell"] as const;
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

/** The terminal's first shell: it becomes the launcher, or starts it below itself, where another tells its exit. */
function sessionOf(leader: (typeof LEADERS)[number], before: string): readonly string[] {
  if (leader === "launcher") {
    return ["/bin/sh", "-c", `${before}exec "$@"`, "sh"];
  }
  const below = `trap : HUP; ${before}"$@"; echo $? >ending; mv ending ended`;
  return ["/bin/sh", "-c", '/bin/sh -c "$@"; exit 1', "sh", below, "sh"];
}

/** Runs `argv` after `before`, both on a terminal that closes once `ready` is said on it, and answers its exit. */
async function hungUp(
  home: string,
  argv: readonly string[],
  on: { readonly leader: (typeof LEADERS)[number]; readonly before?: string },
): Promise<number> {
  const ready = Promise.withResolvers<void>();
  const decoder = new TextDecoder();
  let screen = "";
  const child = Bun.spawn([...sessionOf(on.leader, on.before ?? ""), ...argv], {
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
    throw new Error(`the terminal's first program ended with ${code} before the hang-up: ${screen}`);
  });
  await Promise.race([ready.promise, early]);
  child.terminal?.close();
  if (on.leader === "launcher") {
    await Bun.write(`${home}/closed`, "");
    return await child.exited;
  }
  await child.exited;
  await Bun.write(`${home}/closed`, "");
  await waitFor(
    () => Bun.file(`${home}/ended`).exists(),
    "the launcher's exit",
    () => false,
  );
  return Number(await Bun.file(`${home}/ended`).text());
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

for (const leader of LEADERS) {
  test(`when the ${leader}'s terminal closes, all recording modes keep both streams and the survivor's exit`, async () => {
    for (const { way, options } of WAYS) {
      const home = await ownHome();

      expect(await hungUp(home, launcherIn(home, options, UNTIL_CLOSED + SAYS), { leader }), way).toBe(EXIT);

      const frames = recordIn(home);
      expect(saidOn(frames, "stdout"), way).toBe(SAID.stdout);
      expect(saidOn(frames, "stderr"), way).toBe(`ready\n${SAID.stderr}`);
      expect(outputGaps(frames), way).toEqual([]);
      expect(frames.at(-1), way).toMatchObject({ kind: "closed", code: EXIT, isSealed: true });
    }
  });

  test(`a program whose launcher starts once a terminal its ${leader} leads has closed runs to its end`, async () => {
    const home = await ownHome();

    expect(await hungUp(home, launcherIn(home, [], SAYS), { leader, before: UNTIL_CLOSED })).toBe(EXIT);

    const frames = recordIn(home);
    expect({ stdout: saidOn(frames, "stdout"), stderr: saidOn(frames, "stderr") }).toEqual(SAID);
    expect(outputGaps(frames)).toEqual([]);
  });

  test(`a hang-up of a terminal its ${leader} leads ends the program that does not outlive it`, async () => {
    const home = await ownHome();
    const waits = "echo ready >&2; while :; do sleep 0.05; done";

    expect(await hungUp(home, launcherIn(home, [], waits), { leader })).toBe(HANGUP_EXIT);

    expect(recordIn(home).at(-1)).toMatchObject({ kind: "closed", code: HANGUP_EXIT });
  });
}

for (const { closed, program } of [
  { closed: "stdout", program: "exec dd if=/dev/zero bs=65536 2>/dev/null" },
  { closed: "stderr", program: "exec dd if=/dev/zero bs=65536 >&2 2>/dev/null" },
] as const) {
  test(`closing the ${closed} pipe ends the writer and records that stream as incomplete`, async () => {
    for (const { way, options } of WAYS) {
      // An endless writer: it ends only because the pipe it writes to closes, and goes on for good where one is read on.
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

      expect(await launcher.exited, way).not.toBe(0);
      expect(outputGaps(recordIn(home)), way).toMatchObject([
        { reason: "stream-incomplete", stream: closed },
      ]);
    }
  });
}
