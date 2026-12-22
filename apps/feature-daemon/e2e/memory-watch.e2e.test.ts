import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { createHostFactsMemory } from "@seatd/host/host-facts.memory";
import type { HostFacts } from "@seatd/host/host-facts.port";
import { runSeatd } from "../../cli/src/cli/seatd-run.service.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, drive, unwrap } from "./_harness.ts";

/*
 * `seatd subscribe --memory-below` against a real daemon on a machine whose available memory each test moves: a line
 * when it drops below the low level, at once when it is low already, and one more only once it is back at the recovery
 * level (docs/architecture.md, "Waiting for memory"). The daemon keeps time on a manual clock, so its reads pass as
 * fast as a test drives it.
 */

/** 64 GiB. */
const TOTAL_BYTES = 68_719_476_736;
/** 13 GiB. */
const LOW_BYTES = 13_958_643_712;
/** 15 GiB, above the low level and short of the recovery level: neither low anew nor recovered. */
const BETWEEN_BYTES = 16_106_127_360;
/** 20 GiB. */
const PLENTY_BYTES = 21_474_836_480;
/** 14 GiB and 16 GiB. */
const LEVELS = { belowBytes: 15_032_385_536, recoveredBytes: 17_179_869_184 };
const WATCH = ["subscribe", "--memory-below", "14G", "--memory-recovered", "16G", "--until-stdin-closes"];

/** Enough of the daemon's one-second reads that a level crossed is read, more than once. */
const READS = 5;
const READ_PERIOD_MS = 1000;
const POLL_MS = 5;
/** How often the first test's machine crosses a level: low, recovered, low again. */
const CROSSINGS = 3;
const EXIT_REFUSED = 4;
const TEST_MS = 30_000;

const cleanups = createCleanups();
afterEach(cleanups.runAll);

interface Machine {
  readonly facts: HostFacts;
  availableBytes: number | undefined;
}

function machineWith(availableBytes: number | undefined): Machine {
  const machine: Machine = {
    availableBytes,
    facts: createHostFactsMemory({
      memoryBytes: TOTAL_BYTES,
      availableMemoryBytes: () => machine.availableBytes,
      bootId: "memory-watch-boot",
    }),
  };
  return machine;
}

interface CliRun {
  readonly lines: string[];
  readonly errors: string[];
  readonly code: Promise<number>;
  closeStdin(): void;
}

function startCli(daemon: BootedDaemon, argv: readonly string[]): CliRun {
  const lines: string[] = [];
  const errors: string[] = [];
  const stdin = Promise.withResolvers<string>();
  const code = runSeatd({
    argv,
    environment: {
      env: Object.fromEntries([
        ["SEATD_ROOT", daemon.home.rootDir],
        ["HOME", daemon.home.rootDir],
      ]),
      cwd: daemon.home.rootDir,
      isStdinTty: false,
      output: {
        out: (line: string): void => {
          lines.push(...line.split("\n").filter((part) => part.length > 0));
        },
        err: (line: string): void => {
          errors.push(line);
        },
      },
      readStdin: (): Promise<string> => stdin.promise,
    },
  });
  return { lines, errors, code, closeStdin: (): void => stdin.resolve("") };
}

/** Resolves once the run printed `events` event lines after its acknowledgement. */
async function untilTold(run: CliRun, events: number): Promise<void> {
  while (run.lines.length <= events) {
    if (run.errors.length > 0) {
      throw new Error(`seatd wrote to standard error: ${run.errors.join("\n")}`);
    }
    await Bun.sleep(POLL_MS);
  }
}

/** Moves the machine's memory and lets the daemon read it several times over, whether or not a line comes of it. */
async function settleAt(daemon: BootedDaemon, machine: Machine, availableBytes: number): Promise<void> {
  machine.availableBytes = availableBytes;
  for (let read = 0; read < READS; read += 1) {
    daemon.root.clock.advance(READ_PERIOD_MS);
    await Bun.sleep(POLL_MS);
  }
}

function eventLine(event: "memory-low" | "memory-recovered", availableBytes: number): unknown {
  return { event, availableBytes, totalBytes: TOTAL_BYTES, ...LEVELS };
}

describe("a subscriber to the host's memory", () => {
  test(
    "is told at once that memory is low already, then once a crossing, and nothing while it hovers between levels",
    async () => {
      const machine = machineWith(LOW_BYTES);
      const daemon = await cleanups.startDaemon({ machine: machine.facts });
      const run = startCli(daemon, ["--json", ...WATCH]);
      // No time passes in the daemon: the low memory it started with is told without a read of its own.
      await untilTold(run, 1);
      await settleAt(daemon, machine, BETWEEN_BYTES);
      await settleAt(daemon, machine, LOW_BYTES);
      await settleAt(daemon, machine, PLENTY_BYTES);
      await drive(daemon.root, untilTold(run, 2));
      await settleAt(daemon, machine, BETWEEN_BYTES);
      await settleAt(daemon, machine, PLENTY_BYTES);
      await settleAt(daemon, machine, LOW_BYTES);
      await drive(daemon.root, untilTold(run, CROSSINGS));
      run.closeStdin();
      expect(await drive(daemon.root, run.code)).toBe(0);
      const [ack, ...events] = run.lines.map((line): unknown => JSON.parse(line));
      expect(ack).toEqual({
        ok: true,
        command: "subscribe",
        result: {
          subscribed: true,
          scope: "memory",
          availableBytes: LOW_BYTES,
          totalBytes: TOTAL_BYTES,
          ...LEVELS,
        },
      });
      expect(events).toEqual([
        eventLine("memory-low", LOW_BYTES),
        eventLine("memory-recovered", PLENTY_BYTES),
        eventLine("memory-low", LOW_BYTES),
      ]);
    },
    TEST_MS,
  );
});

describe("a subscriber that starts while enough memory is available", () => {
  test(
    "is told when memory drops below the level after it started, in lines a person reads",
    async () => {
      const machine = machineWith(PLENTY_BYTES);
      const daemon = await cleanups.startDaemon({ machine: machine.facts });
      const run = startCli(daemon, WATCH);
      await untilTold(run, 0);
      machine.availableBytes = LOW_BYTES;
      await drive(daemon.root, untilTold(run, 1));
      machine.availableBytes = PLENTY_BYTES;
      await drive(daemon.root, untilTold(run, 2));
      run.closeStdin();
      expect(await drive(daemon.root, run.code)).toBe(0);
      expect(run.lines).toEqual([
        "subscribed to host memory (low below 14G, recovered at 16G; 20G available now)",
        "memory-low available=13G below=14G",
        "memory-recovered available=20G recovered=16G",
      ]);
    },
    TEST_MS,
  );

  test(
    "is let go when the daemon quiesces for its restart, and does not hold the quiesce",
    async () => {
      const daemon = await cleanups.startDaemon({ machine: machineWith(PLENTY_BYTES).facts });
      const run = startCli(daemon, ["--json", ...WATCH]);
      await untilTold(run, 0);
      expect(unwrap(await drive(daemon.root, daemon.host.quiesce())).isForced).not.toBe(true);
      expect(await run.code).toBe(EXIT_REFUSED);
      expect(run.lines.join("\n")).toContain("the events of host memory stopped: server is quiesced");
    },
    TEST_MS,
  );
});

describe("a memory watch that cannot be kept", () => {
  test(
    "is refused where the host gives no figure for available memory, as macOS does not, and no figure is printed",
    async () => {
      const daemon = await cleanups.startDaemon({ machine: machineWith(undefined).facts });
      const run = startCli(daemon, ["--json", ...WATCH]);
      expect(await run.code).toBe(EXIT_REFUSED);
      expect(run.lines.map((line): unknown => JSON.parse(line))).toEqual([
        {
          ok: false,
          command: "subscribe",
          error: "BACKEND_DENIED",
          reason:
            "this host gives no figure for available memory: seatd reads the Linux kernel's MemAvailable, and macOS has no equal of it",
        },
      ]);
    },
    TEST_MS,
  );

  test(
    "is refused when the recovery level is more than the host has, since it would never be told recovered",
    async () => {
      const daemon = await cleanups.startDaemon({ machine: machineWith(PLENTY_BYTES).facts });
      const run = startCli(daemon, ["--json", "subscribe", "--memory-below", "60G"]);
      expect(await run.code).toBe(EXIT_REFUSED);
      expect(run.lines.join("\n")).toContain(
        "memory would never count as recovered: this host has 64G in all",
      );
    },
    TEST_MS,
  );
});
