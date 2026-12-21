import { describe, expect, test } from "bun:test";
import type { OutWrite } from "../cli/cli-environment.types.ts";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { type SubscribeDaemon, type SubscribeScenario, startSubscribeDaemon } from "./_subscribe-daemon.ts";

/**
 * `seatd subscribe` as a whole command line, against a real client over a real unix socket. Only the daemon
 * is a stand-in, which acknowledges the subscribe and sends the events the scenario names. Integration tests
 * run side by side, so every run makes its own root folder, with its own socket in it, and removes it.
 * One test runs the command as a process of its own, since what it stands on is a real pipe's end.
 */

/** A seat or host token is 64 hex digits long. */
const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);

const OK_EXIT = 0;
const UNKNOWN_SEAT_EXIT = 3;
const CONNECTION_ENDED_EXIT = 4;
/** Far past a run of the command as a process, which ends in well under a second. One still running then has hung. */
const HANG_BOUND_MS = 10_000;

/** What one run printed and how it ended. */
interface Run {
  readonly code: number;
  readonly out: readonly string[];
  readonly err: readonly string[];
}

/** What a scenario does while the command runs: it is handed each line as it is printed, and the daemon. */
type OnLine = (line: string, daemon: SubscribeDaemon) => void;

function makeRoot(): string {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-subscribe-cli.XXXXXX"]);
  if (made.exitCode !== 0) {
    throw new Error(made.stderr.toString());
  }
  return made.stdout.toString().trim();
}

function removeRoot(root: string): void {
  const removed = Bun.spawnSync(["rm", "-rf", "--", root]);
  if (removed.exitCode !== 0) {
    throw new Error(removed.stderr.toString());
  }
}

/**
 * Runs `seatd subscribe builder-a` against a daemon that follows `scenario`. Every result line goes through
 * `onLine` as it is printed. `readerLeavesAt` is the line, counted from 1, whose write finds the reader gone.
 * `stdinEnds` runs the command with `--until-stdin-closes`, and its standard input ends when it settles.
 */
async function runSubscribe(input: {
  readonly scenario: Omit<SubscribeScenario, "root">;
  readonly isJson: boolean;
  readonly onLine?: OnLine;
  readonly readerLeavesAt?: number;
  readonly stdinEnds?: Promise<void>;
}): Promise<Run> {
  const root = makeRoot();
  const daemon = startSubscribeDaemon({ ...input.scenario, root });
  const argv = ["subscribe", "builder-a", "--root", root];
  if (input.isJson) {
    argv.push("--json");
  }
  if (input.stdinEnds !== undefined) {
    argv.push("--until-stdin-closes");
  }
  const out: string[] = [];
  const err: string[] = [];
  const take = (line: string): OutWrite => {
    out.push(line);
    input.onLine?.(line, daemon);
    if (out.length === input.readerLeavesAt) {
      return "closed";
    }
    return "written";
  };
  try {
    const code = await runSeatd({
      argv,
      environment: {
        env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
        cwd: "/",
        isStdinTty: false,
        output: {
          out: (line: string): void => {
            take(line);
          },
          err: (line: string): void => {
            err.push(line);
          },
          writeOut: (line: string): Promise<OutWrite> => Promise.resolve(take(line)),
        },
        readStdin: async () => {
          await input.stdinEnds;
          return "";
        },
      },
    });
    return { code, out, err };
  } finally {
    daemon.stop();
    removeRoot(root);
  }
}

describe("seatd subscribe, events", () => {
  test("prints the acknowledgement, then one JSON line for each event in the order they came", async () => {
    const run = await runSubscribe({
      scenario: { events: ["output", "screen-hash-change", "exit", "diverged"], isHangingUp: true },
      isJson: true,
    });
    const events = run.out.slice(0, -1).map((line) => JSON.parse(line));
    expect(events).toEqual([
      { ok: true, command: "subscribe", result: { seat: "builder-a", subscribed: true } },
      { event: "output", seat: "builder-a" },
      { event: "screen-hash-change", seat: "builder-a" },
      { event: "exit", seat: "builder-a" },
      { event: "diverged", seat: "builder-a" },
    ]);
  });

  test("prints an event a newer daemon added under the name the daemon gave it", async () => {
    const run = await runSubscribe({
      scenario: { events: ["transcript-change"], isHangingUp: true },
      isJson: true,
    });
    expect(run.out.map((line) => JSON.parse(line))[1]).toEqual({
      event: "transcript-change",
      seat: "builder-a",
    });
  });

  test("prints each event as it comes, while the command is still running", async () => {
    // The daemon sends the second event only once the first has been printed, and hangs up only once the
    // second has, so a command that printed nothing until its stream ended would never end here.
    const sent: string[] = [];
    const run = await runSubscribe({
      scenario: { events: ["output"], isHangingUp: false },
      isJson: false,
      onLine: (line: string, daemon: SubscribeDaemon): void => {
        if (line === "output builder-a") {
          sent.push("screen-hash-change");
          daemon.sendEvent("screen-hash-change");
        }
        if (line === "screen-hash-change builder-a") {
          daemon.hangUp();
        }
      },
    });
    expect(sent).toEqual(["screen-hash-change"]);
    expect(run.out).toEqual(["subscribed to builder-a", "output builder-a", "screen-hash-change builder-a"]);
  });
});

describe("seatd subscribe, ending", () => {
  test("ends with exit 0 and no complaint once nobody reads its output", async () => {
    const run = await runSubscribe({
      scenario: { events: ["output", "output", "output"], isHangingUp: false },
      isJson: true,
      readerLeavesAt: 2,
    });
    expect(run.code).toBe(OK_EXIT);
    expect(run.err).toEqual([]);
    // The acknowledgement, and the one event whose write found the reader gone. The daemon never hung up.
    expect(run.out).toHaveLength(2);
  });

  test("reports the connection ending as an unreachable daemon, exit 4, and names the seat", async () => {
    const structured = await runSubscribe({ scenario: { events: [], isHangingUp: true }, isJson: true });
    expect(structured.code).toBe(CONNECTION_ENDED_EXIT);
    const last = JSON.parse(structured.out.at(-1) ?? "null");
    expect(last).toMatchObject({ ok: false, command: "subscribe", error: "UNREACHABLE" });
    expect(last.reason).toStartWith("the events of builder-a stopped: ");

    const plain = await runSubscribe({ scenario: { events: [], isHangingUp: true }, isJson: false });
    expect(plain.code).toBe(CONNECTION_ENDED_EXIT);
    expect(plain.out).toEqual(["subscribed to builder-a"]);
    expect(plain.err[0]).toStartWith(
      "x seatd subscribe builder-a: cannot reach the daemon: the events of builder-a stopped: ",
    );
    expect(plain.err.slice(1)).toEqual([`  UNREACHABLE - exit ${CONNECTION_ENDED_EXIT}`]);
  });
});

describe("seatd subscribe --until-stdin-closes", () => {
  test("ends with exit 0 once its standard input ends, though the daemon holds the connection and events are still read", async () => {
    const stdin = Promise.withResolvers<void>();
    const run = await runSubscribe({
      scenario: { events: ["output"], isHangingUp: false },
      isJson: false,
      stdinEnds: stdin.promise,
      onLine: (line: string): void => {
        if (line === "output builder-a") {
          stdin.resolve();
        }
      },
    });
    expect(run.code).toBe(OK_EXIT);
    expect(run.err).toEqual([]);
    expect(run.out).toEqual(["subscribed to builder-a", "output builder-a"]);
  });

  test("ends right after the acknowledgement when its standard input has already ended, as /dev/null has", async () => {
    const run = await runSubscribe({
      scenario: { events: [], isHangingUp: false },
      isJson: true,
      stdinEnds: Promise.resolve(),
    });
    expect(run.code).toBe(OK_EXIT);
    expect(run.err).toEqual([]);
    expect(run.out.map((line) => JSON.parse(line))).toEqual([
      { ok: true, command: "subscribe", result: { seat: "builder-a", subscribed: true } },
    ]);
  });

  test("run as a process that was handed a pipe, it ends when the pipe's other end closes, with no event to wake it", async () => {
    const root = makeRoot();
    const daemon = startSubscribeDaemon({ root, events: [], isHangingUp: false });
    const entry = Bun.fileURLToPath(new URL("../cli/seatd-entry.ts", import.meta.url));
    const child = Bun.spawn(
      [process.execPath, entry, "subscribe", "builder-a", "--json", "--until-stdin-closes", "--root", root],
      {
        env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const hung = setTimeout(() => child.kill(), HANG_BOUND_MS);
    try {
      // The acknowledgement is read while the pipe is still held, so the command did not end by itself.
      const first = await child.stdout.getReader().read();
      expect(JSON.parse(new TextDecoder().decode(first.value))).toMatchObject({
        ok: true,
        command: "subscribe",
      });

      child.stdin.end();

      expect(await child.exited).toBe(OK_EXIT);
      expect(await new Response(child.stderr).text()).toBe("");
    } finally {
      clearTimeout(hung);
      daemon.stop();
      removeRoot(root);
    }
  });
});

describe("seatd subscribe, text a terminal would act on", () => {
  test("prints an event name's control characters as escapes, as every line seatd prints does", async () => {
    // U+009D opens an OSC string in a terminal that honors the C1 controls, and JSON leaves it as it is.
    const named = "odd\u009dname";
    const plain = await runSubscribe({ scenario: { events: [named], isHangingUp: true }, isJson: false });
    expect(plain.out[1]).toBe("odd\\u009dname builder-a");

    const structured = await runSubscribe({ scenario: { events: [named], isHangingUp: true }, isJson: true });
    expect(structured.out[1]).not.toContain("\u009d");
    expect(JSON.parse(structured.out[1] ?? "null")).toEqual({ event: named, seat: "builder-a" });
  });
});

describe("seatd subscribe, refused", () => {
  test("reports a refused subscribe as the daemon said it, and prints no acknowledgement", async () => {
    const refusal = { ok: false, error: "UNKNOWN_SEAT", reason: "no seat named builder-a" };
    const structured = await runSubscribe({
      scenario: { refusal, events: [], isHangingUp: false },
      isJson: true,
    });
    expect(structured.code).toBe(UNKNOWN_SEAT_EXIT);
    expect(structured.out.map((line) => JSON.parse(line))).toEqual([
      { ok: false, command: "subscribe", error: "UNKNOWN_SEAT", reason: "no seat named builder-a" },
    ]);

    const plain = await runSubscribe({
      scenario: { refusal, events: [], isHangingUp: false },
      isJson: false,
    });
    expect(plain.code).toBe(UNKNOWN_SEAT_EXIT);
    expect(plain.out).toEqual([]);
    expect(plain.err).toEqual([
      "x seatd subscribe builder-a: unknown seat: no seat named builder-a",
      "  UNKNOWN_SEAT - exit 3",
    ]);
  });

  test("a line with no seat is a usage failure that names the command", async () => {
    const err: string[] = [];
    const code = await runSeatd({
      argv: ["subscribe"],
      environment: {
        env: {},
        cwd: "/",
        isStdinTty: false,
        output: {
          out: (): void => undefined,
          err: (line: string): void => {
            err.push(line);
          },
        },
        readStdin: async () => "",
      },
    });
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("usage: seatd subscribe (<seat> [--silent-for <duration>] | (--group");
  });
});
