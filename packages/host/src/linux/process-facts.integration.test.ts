import { describe, expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { testsOn } from "../_platform-tests.ts";
import { createRealProcessWorld } from "../_process-world.ts";
import { processFactsContract } from "../process-facts.contract.ts";
import type { ProcessFact, Read } from "../process-facts.port.ts";
import { type ProcessStart, parseProcessStart } from "../process-start.ts";
import { writeOwnSelf } from "./_own-proc.ts";
import { createLinuxProcessFacts } from "./process-facts.adapter.ts";

testsOn("linux", () => {
  processFactsContract("Linux, over /proc", () => createRealProcessWorld(createLinuxProcessFacts()));
});

/** The variables that make ps print in the C locale and in UTC. */
const LOCALE = "LC_ALL";
const ZONE = "TZ";

/** What `LC_ALL=C TZ=UTC ps -o lstart= -p <pid>` prints for a process's start, trimmed. */
async function psStartOf(pid: number): Promise<string> {
  const ps = Bun.spawn(["ps", "-o", "lstart=", "-p", String(pid)], {
    env: { ...Bun.env, [LOCALE]: "C", [ZONE]: "UTC" },
    stdout: "pipe",
    stderr: "ignore",
  });
  const printed = await new Response(ps.stdout).text();
  await ps.exited;
  return printed.trim();
}

testsOn("linux", () => {
  test("a start's UTC ctime form is what ps prints for the process, and its start form is itself", async () => {
    const facts = createLinuxProcessFacts();
    const read = facts.fact(process.pid);
    if (read.kind !== "known") {
      throw new Error(`this test's own process reads ${read.kind}`);
    }
    expect(facts.startAs(read.value.start, "utc-ctime-seconds")).toBe(await psStartOf(process.pid));
    expect(facts.startAs(read.value.start, "start")).toBe(read.value.start);
  });
});

function startOf(text: string): ProcessStart {
  const start = parseProcessStart(text);
  if (start === undefined) {
    throw new Error(`${text} is no start`);
  }
  return start;
}

/*
 * What only Linux's reader can get wrong, over a /proc of files this test writes: they hold no real process, so they
 * run on any platform.
 */

/** Pids the written /proc holds, each for one case. */
const SLEEPER = 4242;
const ZOMBIE = 4243;
const LONG_LINE = 4244;
const NOBODY = 4245;
const HIGH_TERMINAL = 4246;
const THREADED = 4247;
/** A terminal device number proc(5) prints negative, and the unsigned number stat(2) gives for that device. */
const PRINTED_NEGATIVE_TERMINAL = -2_147_450_880;
const UNSIGNED_TERMINAL = 2_147_516_416;
/** The threads the written task folder holds, out of order. */
const WRITTEN_THREADS = ["4250", "4247", "4249"];
/** A command longer than the reader's bounded read of 4,096 bytes. */
const LONG_COMMAND_BYTES = 5000;
const LONG_COMMAND = "x".repeat(LONG_COMMAND_BYTES);
/** The start, CPU ticks (user 7, system 3) every written stat line gives. */
const WRITTEN_START = "98765";
const WRITTEN_TICKS = 10;
/** A boot at Saturday, November 21, 2026, 16:20:00 UTC, and a start 153.99 s after it, both as /proc writes them. */
const WRITTEN_BOOT_SECOND = 1_795_278_000;
const WRITTEN_START_TICKS = startOf("15399");

/**
 * Reads one pid from a folder laid out as /proc, with its own `self` and these stat lines, or with no table at all
 * when `stats` is undefined, and removes the folder. Integration tests run concurrently, so each has its own.
 */
async function readFrom(
  stats: Readonly<Record<number, string>> | undefined,
  pid: number,
): Promise<Read<ProcessFact>> {
  const root = `/tmp/seatd-proc-root-${crypto.randomUUID()}`;
  try {
    await Bun.write(`${root}/.keep`, "");
    if (stats !== undefined) {
      await writeOwnSelf(root, "1 (self) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0\n");
      await Promise.all(Object.entries(stats).map(([key, line]) => Bun.write(`${root}/${key}/stat`, line)));
    }
    return createLinuxProcessFacts({ procRoot: root }).fact(pid);
  } finally {
    await Bun.spawn(["rm", "-rf", root]).exited;
  }
}

/** A stat line for a process whose command is `command`, in state `state`, on terminal `terminal` (0: none). */
const statLine = (
  pid: number,
  options: { readonly command: string; readonly state: string; readonly terminal?: number },
): string =>
  `${pid} (${options.command}) ${options.state} 1 ${pid} ${pid} ${options.terminal ?? 0} -1 4194560 0 0 0 0 7 3 0 0 20 0 1 0 ${WRITTEN_START} 0 0\n`;

/** The threads `pid` has in a folder laid out as /proc whose task folder holds `tids`, and removes the folder. */
async function threadsFrom(pid: number, tids: readonly string[]): Promise<Read<readonly string[]>> {
  const root = `/tmp/seatd-proc-root-${crypto.randomUUID()}`;
  try {
    await writeOwnSelf(root, "");
    await Promise.all(tids.map((tid) => Bun.write(`${root}/${pid}/task/${tid}/stat`, "")));
    return createLinuxProcessFacts({ procRoot: root }).threads(pid);
  } finally {
    await Bun.spawn(["rm", "-rf", root]).exited;
  }
}

describe("Linux's /proc reader", () => {
  test("a command that holds spaces and a closing parenthesis is read whole, and the fields after it in place", async () => {
    const read = await readFrom(
      { [SLEEPER]: statLine(SLEEPER, { command: "we) ird (name", state: "S" }) },
      SLEEPER,
    );
    expect<unknown>(read).toEqual({
      kind: "known",
      value: {
        pid: SLEEPER,
        start: WRITTEN_START,
        parent: 1,
        group: SLEEPER,
        terminal: 0,
        foregroundGroup: 0,
        isSessionLeader: true,
        run: "sleeping",
        cpuTicks: WRITTEN_TICKS,
        command: "we) ird (name",
      },
    });
  });

  test("a terminal proc(5) prints negative reads as the unsigned device number stat(2) gives", async () => {
    const read = await readFrom(
      {
        [HIGH_TERMINAL]: statLine(HIGH_TERMINAL, {
          command: "sh",
          state: "S",
          terminal: PRINTED_NEGATIVE_TERMINAL,
        }),
      },
      HIGH_TERMINAL,
    );
    expect(read).toMatchObject({ kind: "known", value: { terminal: UNSIGNED_TERMINAL } });
  });

  test("threads are the task folder's entries, sorted, and a process with no folder has none", async () => {
    expect(await threadsFrom(THREADED, WRITTEN_THREADS)).toEqual({
      kind: "known",
      value: ["4247", "4249", "4250"],
    });
    expect((await threadsFrom(NOBODY, [])).kind).toBe("absent");
  });

  test("a zombie is absent, as a process that is gone", async () => {
    const read = await readFrom({ [ZOMBIE]: statLine(ZOMBIE, { command: "done", state: "Z" }) }, ZOMBIE);
    expect(read.kind).toBe("absent");
  });

  test("a stat line longer than the bounded read is unreadable, never a guess", async () => {
    const read = await readFrom({ [LONG_LINE]: `${LONG_LINE} (${LONG_COMMAND}) S 1\n` }, LONG_LINE);
    expect(read.kind).toBe("unreadable");
  });

  test("where no process table can be read, every pid is unreadable and none absent", async () => {
    expect((await readFrom(undefined, 1)).kind).toBe("unreadable");
    expect((await readFrom(undefined, NOBODY)).kind).toBe("unreadable");
  });

  test("a process missing from a readable table is absent", async () => {
    expect((await readFrom({}, NOBODY)).kind).toBe("absent");
  });
});

describe("a /proc of another pid namespace", () => {
  test("a table whose self names another pid numbers processes otherwise: every pid is unreadable and none absent", async () => {
    // What a daemon in a child pid namespace sees of a /proc never remounted for it: its own process under another pid.
    const root = `/tmp/seatd-proc-root-${crypto.randomUUID()}`;
    try {
      await Bun.write(`${root}/${SLEEPER}/stat`, statLine(SLEEPER, { command: "sleep", state: "S" }));
      symlinkSync(String(SLEEPER), `${root}/self`);
      const facts = createLinuxProcessFacts({ procRoot: root });
      expect(facts.fact(SLEEPER).kind).toBe("unreadable");
      expect(facts.identity(NOBODY).kind).toBe("unreadable");
      expect(facts.ofUser().kind).toBe("unreadable");
    } finally {
      await Bun.spawn(["rm", "-rf", root]).exited;
    }
  });
});

describe("a /proc that hides other users' processes", () => {
  test("a table that lists no pid 1 cannot say who is in a group, and the same table listing it can", async () => {
    // What a /proc mounted hidepid=2 shows a user: its own processes only, so a group of root's alone would read empty.
    const root = `/tmp/seatd-proc-root-${crypto.randomUUID()}`;
    try {
      await writeOwnSelf(root, statLine(process.pid, { command: "self", state: "S" }));
      await Bun.write(`${root}/${SLEEPER}/stat`, statLine(SLEEPER, { command: "sleep", state: "S" }));
      const facts = createLinuxProcessFacts({ procRoot: root });
      expect(facts.inGroup(SLEEPER).kind).toBe("unreadable");
      await Bun.write(`${root}/1/stat`, statLine(1, { command: "init", state: "S" }));
      expect(facts.inGroup(SLEEPER)).toEqual({ kind: "known", value: [SLEEPER] });
    } finally {
      await Bun.spawn(["rm", "-rf", root]).exited;
    }
  });
});

test("a start's second is the boot's plus its whole seconds of ticks, and no readable boot dates none", async () => {
  const root = `/tmp/seatd-proc-root-${crypto.randomUUID()}`;
  try {
    await Bun.write(`${root}/stat`, `cpu  1 2 3 4\nbtime ${WRITTEN_BOOT_SECOND}\nprocesses 9\n`);
    await writeOwnSelf(root, "");
    const facts = createLinuxProcessFacts({ procRoot: root });
    expect(facts.startAs(WRITTEN_START_TICKS, "utc-ctime-seconds")).toBe("Sat Nov 21 16:22:33 2026");
    const bootless = createLinuxProcessFacts({ procRoot: `${root}/self` });
    expect(bootless.startAs(WRITTEN_START_TICKS, "utc-ctime-seconds")).toBeUndefined();
  } finally {
    await Bun.spawn(["rm", "-rf", root]).exited;
  }
});
