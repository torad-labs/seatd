import { createSeatReader } from "#adapters/transcripts/seat-reader.adapter.ts";
import type { SeatReader, SeatTable, TranscriptAsk } from "#adapters/transcripts/seat-reader.types.ts";
import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import type { ChildLaunch } from "#kernel/child-launch.ts";
import { createMemoryLogger, type MemoryLogger } from "#kernel/logger.memory.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { seatReaderLaunch } from "./own-build.ts";

/*
 * The daemon's seat reader as its integration tests drive it: the daemon's own build, started as the daemon starts
 * it, beside two seats, one read from the host at once and one whose process record is a pipe the test answers after
 * a while, or never (10-hot-path-and-performance.md, A seat whose files do not answer).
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
/** The messages the reader logs when a reader it started ended, or could not be told to start, before it was ready. */
const FAILED_START_MESSAGES: readonly string[] = [
  "a seat reader ended on its own; another takes its place",
  "sending start message to a seat reader failed; retiring reader",
];

/** The daemon's own reader launch, which starts only while the `allow` file exists. */
function gatedLaunch(allow: string): ChildLaunch {
  const launch = seatReaderLaunch([]);
  return {
    env: launch.env,
    command: ["/bin/sh", "-c", '[ -e "$1" ] || exit 1; shift; exec "$@"', "gate", allow, ...launch.command],
  };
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

/** How often the count file is read while the test waits on the slow seat's file. */
export const POLL_MS = 5;

export interface Rig {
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
  /** From now on a new reader fails to start: its launch exits before it is ready. */
  failStarts(): void;
  /** Answers the slow seat's never-answering file once for each open of one read. */
  answerSlow(): void;
  /** How many reader starts have failed so far, as the reader logs each. */
  failedStarts(): number;
}

/** The reader and its two seats; the slow seat's record answers after SLOW_FILE_S, or never. */
export function readerRig(slowFile: "slow" | "never"): Rig {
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
  const allow = `${home}/allow`;
  run(["touch", allow]);
  const answerers: Bun.Subprocess[] = [];
  const reader = createSeatReader({
    launch: gatedLaunch(allow),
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
    failStarts: (): void => {
      run(["rm", "-f", allow]);
    },
    answerSlow: (): void => {
      const script = 'for open in $(seq "$2"); do : > "$1"; sleep 0.1; done';
      answerers.push(
        Bun.spawn(["sh", "-c", script, "answer", pipe, String(OPENS_PER_READ)], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }),
      );
    },
    failedStarts: (): number =>
      logger.lines().filter((line) => line.level === "error" && FAILED_START_MESSAGES.includes(line.message))
        .length,
    close: async (): Promise<void> => {
      await reader.close();
      for (const answerer of answerers) {
        answerer.kill("SIGKILL");
      }
      server?.kill("SIGKILL");
      for (const sleeper of sleepers) {
        sleeper.kill("SIGKILL");
      }
      run(["rm", "-rf", home]);
    },
  };
}

export async function timed<T>(call: () => Promise<T>): Promise<{ readonly ms: number; readonly value: T }> {
  const started = performance.now();
  const value = await call();
  return { ms: performance.now() - started, value };
}
