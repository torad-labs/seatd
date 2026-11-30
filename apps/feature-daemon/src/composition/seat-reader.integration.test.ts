import { expect, test } from "@seatd/host/_seated-tests";
import { createSeatReader } from "#adapters/transcripts/seat-reader.adapter.ts";
import type { SeatReader, SeatTable, TranscriptAsk } from "#adapters/transcripts/seat-reader.types.ts";
import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import { createMemoryLogger, type MemoryLogger } from "#kernel/logger.memory.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { seatReaderLaunch } from "./own-build.ts";

/*
 * The daemon's seat reader, the daemon's own build started as the daemon starts it, beside two seats: one whose
 * processes the reader reads from the host at once, and one whose process record is a pipe the test answers only
 * after a while, or never (10-hot-path-and-performance.md, A seat whose files do not answer). The reader reads the
 * host as the daemon does, so the slow file is the one a seat's harness writes, which the reader opens for each
 * transcript order that asks for the seat's record. Each test stands its own, since the tests of this file run at once.
 */

/** The slow seat's harness, which records its session under its pid as Claude Code does. */
const SLOW_PROVIDER = "slow-records";
const RECORDS = ".slow/sessions";
const SLOW_LAYOUT: TranscriptLayout = {
  format: "processRecords",
  recordsDir: RECORDS,
  projectsDir: ".slow/projects",
};
/** What a read of the slow seat asks: its live process's record, which opens the record file. */
const RECORD_ASK: TranscriptAsk = { record: { timestamp: "at", rules: [] }, hasAssistant: false };
/**
 * A read of a seat's record opens it twice: once to see whether the leader recorded its session, and once to read the
 * record of the process that did, the leader again when no child did (harness-record.adapter.ts).
 */
const OPENS_PER_READ = 2;
/**
 * How long the slow seat's record takes to answer each time it is opened, so a read, which opens it twice, takes up to
 * 1.3 s with the server's 0.1 s after each answer. At 0.7 s a read measured about 1.5 s under the whole folder's load,
 * near enough the 2 s after which the reader pauses a seat that scheduling took it past, and a paused seat never opens
 * the file again. Two reads one after another still reach past 2 s at their slow end, which is what lets another
 * seat's 2 s bound catch a reader that shares one reader between seats.
 */
const SLOW_FILE_S = "0.55";
/** How many asks of the slow seat the test makes between each open of its file. */
const ASKS_PER_OPEN = 4;
/** How many opens of the slow seat's file the asks are spread over: the window ends by this count, never a clock. */
const ASK_OPENS = 8;
/** How often the count file is read while the test waits on the slow seat's file. */
const POLL_MS = 5;
/** The item's 2 s: far shorter than the slow seat's reads would add up to one after another. */
const FAST_WITHIN_MS = 2000;
/** Far under the 5 s a reader is given on one order: the others go to another reader once it is held. */
const HANDED_WITHIN_MS = 2000;
const PAUSED_WITHIN_MS = 200;
const TEST_MS = 30_000;

interface Rig {
  readonly reader: SeatReader;
  readonly logger: MemoryLogger;
  /** Reads the fast seat's processes; the reader answers it from the host at once. */
  readFast(): Promise<unknown>;
  /** Reads the slow seat's record, which waits on the test's pipe. */
  readSlow(): Promise<unknown>;
  /** Opens of the slow seat's record the file has answered so far; each read opens it twice. */
  opens(): Promise<number>;
  /** Reads of the slow seat's record answered so far: its opens come in pairs. */
  served(): Promise<number>;
  /** Waits until the file has answered `atLeast` opens, giving the count it saw: a read has begun. */
  awaitOpens(atLeast: number): Promise<number>;
  /** Waits until `atLeast` reads are answered, each read's pair of opens released, giving the count it saw. */
  awaitServed(atLeast: number): Promise<number>;
  close(): Promise<void>;
}

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

function run(command: readonly string[]): string {
  const done = Bun.spawnSync([...command], { stdout: "pipe", stderr: "pipe" });
  if (done.exitCode !== 0) {
    throw new Error(`${command.join(" ")}: ${done.stderr.toString()}`);
  }
  return done.stdout.toString().trim();
}

/**
 * Each time the reader opens the pipe, the open is answered after `seconds`: the pipe is opened to write, which lets
 * the reader's open return, and closed again unwritten, since the reader finds no regular file there and reads none.
 * Each answer is counted; the pause after it lets the reader close the pipe before it is opened again.
 */
function servePipe(
  pipe: string,
  options: { readonly seconds: string; readonly count: string },
): Bun.Subprocess {
  return Bun.spawn(
    [
      "sh",
      "-c",
      'while :; do sleep "$1"; : > "$2"; echo served >> "$3"; sleep 0.1; done',
      "serve",
      options.seconds,
      pipe,
      options.count,
    ],
    { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
  );
}

/** The seat table the slow seat's record is found by: its harness's layout, its declaration and its process. */
function tableOf(options: {
  readonly home: string;
  readonly slowPid: number;
  readonly startedAtMs: number;
}): SeatTable {
  return {
    seats: {
      slow: {
        declaration: { provider: SLOW_PROVIDER, workDir: options.home },
        launchEnv: undefined,
        process: { pid: options.slowPid, startedAtMs: options.startedAtMs },
        binding: undefined,
      },
    },
    seatProcesses: [],
    layouts: { [SLOW_PROVIDER]: SLOW_LAYOUT },
  };
}

/** The slow seat's file answers, counted for the test: the opens it has answered, and the reads their pairs make. */
function openCounter(
  count: string,
  logger: MemoryLogger,
): Pick<Rig, "opens" | "served" | "awaitOpens" | "awaitServed"> {
  /** The opens of the slow seat's record the file has answered: one line each, as its server writes them. */
  const countedOpens = async (): Promise<number> => {
    let text = "";
    try {
      text = await Bun.file(count).text();
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
    return text.split("\n").filter((line) => line.length > 0).length;
  };
  /** Whether the reader has paused the slow seat for a read that took longer than its 2 s. */
  const slowSeatPaused = (): boolean =>
    logger.lines().some((line) => line.level === "warn" && line.fields?.seat === "slow");
  /** Waits on the file's own count, never a clock, until it shows `atLeast` opens answered. */
  const awaitOpens = async (atLeast: number): Promise<number> => {
    let seen = await countedOpens();
    while (seen < atLeast) {
      // A paused seat is sent no order, so no further open can come. Say why here rather than hang, and never soften
      // the read's timing to hide it: a pause means the fixture asked the reader for more than it was built to bear.
      if (slowSeatPaused()) {
        throw new Error(
          `the reader paused the slow seat before its file reached ${atLeast} opens (saw ${seen})`,
        );
      }
      await Bun.sleep(POLL_MS);
      seen = await countedOpens();
    }
    return seen;
  };
  return {
    opens: countedOpens,
    served: async (): Promise<number> => Math.floor((await countedOpens()) / OPENS_PER_READ),
    awaitOpens,
    awaitServed: async (atLeast: number): Promise<number> =>
      Math.floor((await awaitOpens(atLeast * OPENS_PER_READ)) / OPENS_PER_READ),
  };
}

/** The reader and its two seats; the slow seat's record answers after SLOW_FILE_S, or never. */
function readerRig(slowFile: "slow" | "never"): Rig {
  const home = run(["mktemp", "-d", "/tmp/seatd-reader-test-XXXXXX"]);
  const sleepers = [Bun.spawn(["sleep", "600"]), Bun.spawn(["sleep", "600"])];
  const [fastPid = 0, slowPid = 0] = sleepers.map((sleeper) => sleeper.pid);
  const startedAtMs = Date.now();
  run(["mkdir", "-p", `${home}/${RECORDS}`]);
  const pipe = `${home}/${RECORDS}/${slowPid}.json`;
  run(["mkfifo", pipe]);
  const count = `${home}/served`;
  let server: Bun.Subprocess | undefined;
  if (slowFile === "slow") {
    server = servePipe(pipe, { seconds: SLOW_FILE_S, count });
  }
  const logger = createMemoryLogger();
  const reader = createSeatReader({
    launch: seatReaderLaunch([]),
    homeDir: home,
    logger,
    tableOf: () => tableOf({ home, slowPid, startedAtMs }),
    recordRunningSession: (): void => undefined,
  });
  return {
    reader,
    logger,
    readFast: () => reader.processes(seatNamed("fast"), { owner: { pid: fastPid }, isFresh: false }),
    readSlow: () => reader.transcript(seatNamed("slow"), RECORD_ASK),
    ...openCounter(count, logger),
    close: async (): Promise<void> => {
      await reader.close();
      server?.kill("SIGKILL");
      for (const sleeper of sleepers) {
        sleeper.kill("SIGKILL");
      }
      run(["rm", "-rf", home]);
    },
  };
}

async function timed<T>(call: () => Promise<T>): Promise<{ readonly ms: number; readonly value: T }> {
  const started = performance.now();
  const value = await call();
  return { ms: performance.now() - started, value };
}

test(
  "a seat whose files are slow, asked again and again, holds another seat's reads back under 2 s and is read once at a time",
  async () => {
    const rig = readerRig("slow");
    try {
      const servedBefore = await rig.served();
      const slowAsks: Promise<unknown>[] = [];
      const fastTimes: number[] = [];
      const fastAnswers: unknown[] = [];
      let opens = await rig.opens();
      // The asks run until the file has answered ASK_OPENS opens, not until a clock says so. Each round asks
      // ASKS_PER_OPEN times before the seat's next read has begun, so those asks wait and join it, and then reads
      // the fast seat while the slow reader is on that read. Waiting on the file's own count, never a sleep, is
      // what makes the last ask's place in the window exact however loaded the machine is.
      for (let round = 0; round < ASK_OPENS; round += 1) {
        for (let ask = 0; ask < ASKS_PER_OPEN; ask += 1) {
          slowAsks.push(rig.readSlow());
        }
        // The file has answered one more open: the slow reader is on its read, so the fast seat's reads asked now
        // are what that read must not hold back.
        opens = await rig.awaitOpens(opens + 1);
        for (let ask = 0; ask < ASKS_PER_OPEN; ask += 1) {
          const { ms, value } = await timed(rig.readFast);
          fastTimes.push(ms);
          fastAnswers.push(value);
        }
      }
      const slowAnswers = await Promise.all(slowAsks);
      // Every ask is answered before the rig closes, never lost after it.
      expect(fastAnswers.every((answer) => answer !== undefined)).toBe(true);
      expect(Math.max(...fastTimes)).toBeLessThan(FAST_WITHIN_MS);
      // Every ask of the slow seat is answered with what its record says, by far fewer reads than there were asks.
      expect(slowAnswers.every((answer) => answer !== undefined)).toBe(true);
      expect((await rig.served()) - servedBefore).toBeLessThan(slowAsks.length / 2);
    } finally {
      await rig.close();
    }
  },
  TEST_MS,
);

test(
  "a seat whose files never answer holds another seat's reads back under 2 s, and is not read for a while once its reader is ended",
  async () => {
    const rig = readerRig("never");
    try {
      expect(await rig.readFast()).toBeDefined();
      const stuck = rig.readSlow();
      const { ms, value } = await timed(rig.readFast);
      expect(value).toBeDefined();
      expect(ms).toBeLessThan(HANDED_WITHIN_MS);
      expect(await stuck).toBeUndefined();
      const paused = await timed(rig.readSlow);
      expect(paused.value).toBeUndefined();
      expect(paused.ms).toBeLessThan(PAUSED_WITHIN_MS);
      const warned = rig.logger
        .lines()
        .filter((line) => line.level === "warn" && line.fields?.seat === "slow");
      expect(warned.length).toBeGreaterThan(0);
    } finally {
      await rig.close();
    }
  },
  TEST_MS,
);

test(
  "a seat whose files are slow is read by one reader at a time, from the first moments of its read",
  async () => {
    const rig = readerRig("slow");
    try {
      const servedBefore = await rig.served();
      const opensBefore = await rig.opens();
      const first = rig.readSlow();
      // The file has answered the first of the read's two opens: the read has begun and no answer of it is out yet,
      // so another ask now is a read of its own rather than one that joins it. The file's own count decides that,
      // never a sleep that hopes the reader got there.
      await rig.awaitOpens(opensBefore + 1);
      const second = rig.readSlow();
      expect(await first).toBeDefined();
      expect(await second).toBeDefined();
      // Both reads' opens are answered and counted: two readers on the file would have shared its one answer.
      expect((await rig.awaitServed(servedBefore + 2)) - servedBefore).toBe(2);
    } finally {
      await rig.close();
    }
  },
  TEST_MS,
);
