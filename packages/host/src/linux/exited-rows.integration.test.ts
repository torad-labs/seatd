import { describe, expect, test } from "bun:test";
import { testsOn } from "../_platform-tests.ts";
import type { ProcessFacts, Read } from "../process-facts.port.ts";
import type { ProcessStart } from "../process-start.ts";
import { writeOwnSelf } from "./_own-proc.ts";
import { createLinuxProcessFacts } from "./process-facts.adapter.ts";

/*
 * The row Linux's /proc shows of a process that has exited and is left unreaped, read as proof that its life is over
 * only where every thread of it has ended: a stat line in state `Z` with one thread. A `Z` row with more threads is a
 * process whose first thread exited while another still runs, and it is alive.
 */

/** Pids the written /proc holds, each for one case. */
const EXITED = 4301;
const THREAD_LEFT = 4302;
const SLEEPER = 4303;
const NOBODY = 4304;
const CUT_SHORT = 4305;
/** The start every written stat line gives. */
const WRITTEN_START = "98765";
/** How often a wait on the real kernel reads again, and how long it waits. */
const POLL_MS = 20;
const SETTLE_MS = 5000;

/** A stat line in state `state` with `threads` threads, as proc(5) writes one. */
function statLine(pid: number, options: { readonly state: string; readonly threads: number }): string {
  return `${pid} (prog) ${options.state} 1 ${pid} ${pid} 0 -1 4194560 0 0 0 0 7 3 0 0 20 0 ${options.threads} 0 ${WRITTEN_START} 0 0\n`;
}

/** What `read` answers over a folder laid out as /proc with these stat lines, or no table where undefined. */
async function readFrom<Value>(
  stats: Readonly<Record<number, string>> | undefined,
  read: (facts: ProcessFacts) => Read<Value>,
): Promise<Read<Value>> {
  const root = `/tmp/seatd-proc-root-${crypto.randomUUID()}`;
  try {
    await Bun.write(`${root}/.keep`, "");
    if (stats !== undefined) {
      await writeOwnSelf(root, "1 (self) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0\n");
      await Promise.all(Object.entries(stats).map(([key, line]) => Bun.write(`${root}/${key}/stat`, line)));
    }
    return read(createLinuxProcessFacts({ procRoot: root }));
  } finally {
    await Bun.spawn(["rm", "-rf", root]).exited;
  }
}

/** The exited row a reader shows for `pid`: one that shows none, as another namespace's table, proves nothing. */
function exitedOf(pid: number): (facts: ProcessFacts) => Read<ProcessStart> {
  return (facts: ProcessFacts): Read<ProcessStart> => {
    if (facts.exited === undefined) {
      return { kind: "unreadable", reason: "this reader shows no exited rows" };
    }
    return facts.exited(pid);
  };
}

describe("an exited row in Linux's /proc", () => {
  test("a zombie whose every thread has ended shows the start of the life that exited", async () => {
    const read = await readFrom({ [EXITED]: statLine(EXITED, { state: "Z", threads: 1 }) }, exitedOf(EXITED));
    expect<unknown>(read).toEqual({ kind: "known", value: WRITTEN_START });
  });

  test("a zombie row with a thread still running is a process whose first thread exited, and shows no exited row", async () => {
    const lines = { [THREAD_LEFT]: statLine(THREAD_LEFT, { state: "Z", threads: 2 }) };
    expect((await readFrom(lines, exitedOf(THREAD_LEFT))).kind).toBe("absent");
  });

  test("a live process shows no exited row, nor does a pid the table has no process of", async () => {
    const lines = { [SLEEPER]: statLine(SLEEPER, { state: "S", threads: 1 }) };
    expect((await readFrom(lines, exitedOf(SLEEPER))).kind).toBe("absent");
    expect((await readFrom({}, exitedOf(NOBODY))).kind).toBe("absent");
  });

  test("a line cut short, and a table that cannot be read, prove nothing", async () => {
    const lines = { [CUT_SHORT]: `${CUT_SHORT} (prog) Z 1` };
    expect((await readFrom(lines, exitedOf(CUT_SHORT))).kind).toBe("unreadable");
    expect((await readFrom(undefined, exitedOf(EXITED))).kind).toBe("unreadable");
  });
});

/** A program started for a test, and the pid it printed first: its own, or its child's. */
interface Started {
  readonly program: Bun.Subprocess<"ignore", "pipe", "ignore">;
  readonly pid: number;
}

async function started(argv: readonly string[]): Promise<Started> {
  const program = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  let written = "";
  for await (const chunk of program.stdout) {
    written += new TextDecoder().decode(chunk);
    if (written.includes("\n")) {
      break;
    }
  }
  return { program, pid: Number(written.slice(0, written.indexOf("\n"))) };
}

/** Waits until `isDone` holds, reading again every `POLL_MS`, for at most `SETTLE_MS`. */
async function settled(isDone: () => boolean): Promise<void> {
  const until = Date.now() + SETTLE_MS;
  while (!isDone() && Date.now() < until) {
    await Bun.sleep(POLL_MS);
  }
}

/** A child that exits after a second and is never reaped, its parent printing its pid first. */
const UNREAPED_CHILD = `$|=1; my $c = fork; if (!$c) { select(undef, undef, undef, 1); exit 0 } print "$c\\n"; sleep 600`;
/** A program whose first thread exits after printing its pid, while a second thread sleeps on. */
const FIRST_THREAD_LEAVES = [
  "import ctypes, os, threading, time",
  "threading.Thread(target=lambda: time.sleep(600), daemon=False).start()",
  "print(os.getpid(), flush=True)",
  "ctypes.CDLL(None).pthread_exit(None)",
].join("\n");

testsOn("linux", () => {
  test("the running kernel shows a zombie's exited row with the start its life had", async () => {
    const facts = createLinuxProcessFacts();
    const unreaped = await started(["perl", "-e", UNREAPED_CHILD]);
    try {
      const lived = facts.identity(unreaped.pid);
      if (lived.kind !== "known") {
        throw new Error(`the child reads ${lived.kind} while it runs`);
      }
      await settled(() => facts.identity(unreaped.pid).kind === "absent");
      expect(facts.identity(unreaped.pid).kind).toBe("absent");
      expect<unknown>(exitedOf(unreaped.pid)(facts)).toEqual({ kind: "known", value: lived.value.start });
    } finally {
      unreaped.program.kill("SIGKILL");
      await unreaped.program.exited;
    }
  });

  test("the running kernel shows no exited row for a process whose first thread exited while another runs", async () => {
    const facts = createLinuxProcessFacts();
    const leaving = await started(["python3", "-I", "-c", FIRST_THREAD_LEAVES]);
    try {
      await settled(() => facts.identity(leaving.pid).kind === "absent");
      expect(facts.identity(leaving.pid).kind).toBe("absent");
      expect(exitedOf(leaving.pid)(facts).kind).toBe("absent");
    } finally {
      leaving.program.kill("SIGKILL");
      await leaving.program.exited;
    }
  });
});
