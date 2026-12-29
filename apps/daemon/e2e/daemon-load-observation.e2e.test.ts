import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { testsOn } from "@seatd/host/_platform-tests";
import { afterAll, beforeAll, expect, test } from "@seatd/host/_seated-tests";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import { SEAT_READER_FLAG } from "#adapters/transcripts/seat-reader-child.adapter.ts";
import { type HolderActivityRig, holderActivityRig, until, unwrap } from "./_holder-activity-rig.ts";
import { childrenWithArgument } from "./_process-reads.ts";

/*
 * Reading what the seats do never holds the daemon's main loop (10-hot-path-and-performance.md, Reading the seats). One
 * isolated daemon runs a dozen seats with a small tree of processes each, one that prints, and a shell at its prompt. It
 * reads every seat through its seat reader, a child process: holding that still stands for files that never answer.
 */

const TREE_SEATS = 12;
const TREE = ["-c", "sleep 600 & sleep 600 & (sleep 600 & wait) & wait"];
const PRINTER = ["-c", "while :; do echo tick; sleep 0.2; done"];
/** The daemon takes the most seats it may, since its cap counts every seat scope of the user. */
const SETTINGS: Readonly<Record<string, string>> = Object.fromEntries([["SEATD_MAX_SEATS", "256"]]);
const TEST_MS = 60_000;
const HELD_TEST_MS = 90_000;
/** How long any call may take while a seat's reads do not answer. */
const ANSWER_MS = 2000;
/** How long the reader is held still: past the time the daemon gives one read before it starts another reader. */
const HELD_MS = 8000;
/** The whoami calls timed each way, and the pause before each. */
const WHOAMI_CALLS = 40;
const WHOAMI_GAP_MS = 20;
const HALF = 2;
const LOADED_TIMES = 3;
const COMPARE_ROUNDS = 3;
const PRINTING_MS = 2000;
const POLL_MS = 100;
const MS_PER_S = 1000;

let rig: HolderActivityRig;
const treeSeats = Array.from({ length: TREE_SEATS }, (_unused, index) => `tree-${index}`);

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / HALF)] ?? Number.POSITIVE_INFINITY;
}

async function timed<T>(call: () => Promise<T>): Promise<{ readonly ms: number; readonly value: T }> {
  const started = performance.now();
  const value = await call();
  return { ms: performance.now() - started, value };
}

/** A connection of the test's own beside the rig's, as another client of the daemon would have. */
async function anotherClient(): Promise<SeatdClient> {
  const token = (await Bun.file(`${rig.home}/state/host.token`).text()).trim();
  return unwrap(await createSeatdClient({ socketPath: `${rig.home}/state/seatd.sock`, token }));
}

/** What one whoami takes, once whatever was just let go or held still has settled. */
async function settledWhoamiMs(client: SeatdClient): Promise<number> {
  await Bun.sleep(WHOAMI_GAP_MS);
  const { ms } = await timed(async () => unwrap(await client.whoami()));
  return ms;
}

/** Another process asking list again and again until stopped; it answers how many lists it got. */
interface ListHammer {
  signal(signal: "SIGSTOP" | "SIGCONT"): void;
  stop(): Promise<{ readonly answered: number; readonly failed: number }>;
}

async function listHammer(): Promise<ListHammer> {
  const child = Bun.spawn(
    [
      process.execPath,
      Bun.fileURLToPath(new URL("./_list-hammer.ts", import.meta.url)),
      `${rig.home}/state/seatd.sock`,
      `${rig.home}/state/host.token`,
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let printed = (await lines.read()).value ?? "";
  if (!printed.includes("asking")) {
    throw new Error(`the list hammer did not start: ${printed}`);
  }
  return {
    signal: (signal: "SIGSTOP" | "SIGCONT"): void => child.kill(signal),
    stop: async (): Promise<{ readonly answered: number; readonly failed: number }> => {
      await child.stdin.end();
      for (let chunk = await lines.read(); !chunk.done; chunk = await lines.read()) {
        printed += chunk.value;
      }
      await child.exited;
      return JSON.parse(printed.slice(printed.indexOf("{")));
    },
  };
}

/** The daemon's seat reader: the child process of the daemon started with the reader's flag. */
async function seatReaderPid(): Promise<number | undefined> {
  return (await childrenWithArgument(rig.daemonPid, SEAT_READER_FLAG))[0];
}

/** The connections of the clients a held reader is measured with: a connection answers its verbs in order. */
interface Callers {
  readonly whoami: SeatdClient;
  readonly list: SeatdClient;
  readonly printer: SeatdClient;
  readonly tree: SeatdClient;
}

/** One whoami, one list, the printer's status and one tree seat's, each on its own connection, with their times. */
function roundOfCalls(callers: Callers, round: number): Promise<(readonly [string, number])[]> {
  const tree = treeSeats[round % treeSeats.length] ?? "tree-0";
  return Promise.all([
    timed(async () => unwrap(await callers.whoami.whoami())).then(({ ms }) => ["whoami", ms] as const),
    timed(async () => unwrap(await callers.list.list())).then(({ ms }) => ["list", ms] as const),
    timed(async () => unwrap(await callers.printer.status("printer"))).then(
      ({ ms }) => ["status", ms] as const,
    ),
    timed(async () => unwrap(await callers.tree.status(tree))).then(({ ms }) => ["status", ms] as const),
  ]);
}

/** Lets a held reader go on, if the daemon has not ended it already. */
function resume(pid: number | undefined): void {
  if (pid === undefined) {
    return;
  }
  try {
    process.kill(pid, "SIGCONT");
  } catch (error: unknown) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
      throw error;
    }
  }
}

function stateOf(result: StatusResult): string | undefined {
  return result.activity?.state;
}

beforeAll(async () => {
  rig = await holderActivityRig(SETTINGS);
  const workDir = `${rig.home}/work`;
  for (const seat of treeSeats) {
    unwrap(await rig.host.spawn({ seat, provider: "/bin/sh", extraArgs: TREE, workDir }));
  }
  unwrap(await rig.host.spawn({ seat: "printer", provider: "/bin/sh", extraArgs: PRINTER, workDir }));
  unwrap(
    await rig.host.spawn({
      seat: "starter",
      provider: "/bin/bash",
      extraArgs: ["--noprofile", "--norc"],
      workDir,
    }),
  );
});

afterAll(async () => {
  await rig?.close();
});

test(
  "whoami answers within three times its idle time while another client asks list again and again",
  async () => {
    const client = await anotherClient();
    try {
      const lists = await listHammer();
      const idle: number[] = [];
      const loaded: number[] = [];
      let asked: Awaited<ReturnType<typeof lists.stop>>;
      try {
        // Timed in turn, so the machine slows both alike. The list first outlasts the one the lister was still owed.
        for (let call = 0; call < WHOAMI_CALLS; call += 1) {
          lists.signal("SIGSTOP");
          unwrap(await client.list());
          idle.push(await settledWhoamiMs(client));
          lists.signal("SIGCONT");
          loaded.push(await settledWhoamiMs(client));
        }
      } finally {
        lists.signal("SIGCONT");
        asked = await lists.stop();
      }
      expect(asked.failed).toBe(0);
      expect(asked.answered).toBeGreaterThan(0);
      expect(median(loaded)).toBeLessThanOrEqual(LOADED_TIMES * median(idle));
    } finally {
      client.close();
    }
  },
  TEST_MS,
);

test(
  "list shows each seat's activity as status reports it just before and just after",
  async () => {
    const listed: string[] = [];
    const reported: string[] = [];
    for (const seat of ["printer", "starter", ...treeSeats.slice(0, LOADED_TIMES)]) {
      for (let round = 0; round < COMPARE_ROUNDS; round += 1) {
        const before = stateOf(unwrap(await rig.host.status(seat)));
        const row = unwrap(await rig.host.list()).seats.find((entry) => entry.seat === seat);
        const after = stateOf(unwrap(await rig.host.status(seat)));
        // A seat whose state changed between the two status calls has no one state for list to show.
        if (before === after) {
          listed.push(`${seat} ${row?.activity}`);
          reported.push(`${seat} ${before}`);
        }
      }
    }
    expect(listed.length).toBeGreaterThan(0);
    expect(listed).toEqual(reported);
  },
  TEST_MS,
);

// Its baseline is an unprofiled shell read idle at its prompt, which only Linux proves (its holder sees the shell
// blocked reading the terminal); a Mac's holder has no such evidence, so the shell never reads idle there (the
// macOS plan, "What macOS cannot match" 3), and the case is Linux's.
testsOn("linux", () => {
  test(
    "a shell that starts printing shows working in list and in status within 2 s",
    async () => {
      await until(async () => {
        const row = unwrap(await rig.host.list()).seats.find((listed) => listed.seat === "starter");
        const status = stateOf(unwrap(await rig.host.status("starter")));
        return (row?.activity === "idle" && status === "idle") || undefined;
      }, "the shell at its prompt to read idle");
      const wrote = performance.now();
      unwrap(
        await rig.host.write({
          seat: "starter",
          bytes: "while :; do echo tick; sleep 0.2; done\r",
        }),
      );
      let inList: number | undefined;
      let inStatus: number | undefined;
      while (
        performance.now() - wrote < HALF * PRINTING_MS &&
        (inList === undefined || inStatus === undefined)
      ) {
        const row = unwrap(await rig.host.list()).seats.find((entry) => entry.seat === "starter");
        if (inList === undefined && row?.activity === "working") {
          inList = performance.now() - wrote;
        }
        if (inStatus === undefined && stateOf(unwrap(await rig.host.status("starter"))) === "working") {
          inStatus = performance.now() - wrote;
        }
        await Bun.sleep(POLL_MS);
      }
      expect(inList).toBeLessThanOrEqual(PRINTING_MS);
      expect(inStatus).toBeLessThanOrEqual(PRINTING_MS);
    },
    TEST_MS,
  );
});

test(
  "while the seat reader does not answer, whoami, list and status answer within 2 s, and reading resumes",
  async () => {
    const callers: Callers = {
      whoami: await anotherClient(),
      list: await anotherClient(),
      printer: await anotherClient(),
      tree: await anotherClient(),
    };
    const held = await seatReaderPid();
    expect(held).toBeDefined();
    const heldAt = Date.now();
    process.kill(held ?? 0, "SIGSTOP");
    const slowest: Record<string, number> = { whoami: 0, list: 0, status: 0 };
    try {
      for (let round = 0; Date.now() - heldAt < HELD_MS; round += 1) {
        for (const [verb, ms] of await roundOfCalls(callers, round)) {
          slowest[verb] = Math.max(slowest[verb] ?? 0, ms);
        }
        await Bun.sleep(MS_PER_S / HALF);
      }
    } finally {
      resume(held);
      for (const caller of Object.values(callers)) {
        caller.close();
      }
    }
    expect(slowest.whoami).toBeLessThan(ANSWER_MS);
    expect(slowest.list).toBeLessThan(ANSWER_MS);
    expect(slowest.status).toBeLessThan(ANSWER_MS);
    // The held reader was ended and another took its orders: every seat but the one it was on is read again.
    await until(async () => {
      const reader = await seatReaderPid();
      return (reader !== undefined && reader !== held) || undefined;
    }, "another seat reader");
    const fresh = await until(async () => {
      const sampled = await Promise.all(
        [...treeSeats, "printer"].map(async (seat) => {
          const status = unwrap(await rig.host.status(seat));
          return (status.activity?.evidence?.sampledAt ?? 0) > heldAt;
        }),
      );
      const count = sampled.filter(Boolean).length;
      return (count >= treeSeats.length && count) || undefined;
    }, "the seats to be read again");
    expect(fresh).toBeGreaterThanOrEqual(treeSeats.length);
  },
  HELD_TEST_MS,
);
