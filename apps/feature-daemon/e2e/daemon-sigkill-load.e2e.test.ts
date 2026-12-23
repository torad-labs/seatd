import { expect, test } from "@seatd/host/_seated-tests";
import { type HolderActivityRig, holderActivityRig, until, unwrap } from "./_holder-activity-rig.ts";

/*
 * The daemon killed with SIGKILL while clients write to its seats, again and again (#126). The terminal holder is a
 * separate process, so each seat's program lives on and keeps every line it read, in its own file: that file, not
 * anything the daemon says, is what the test checks. A write the daemon answered `ok` was handed to the holder and
 * must be in the file exactly once; a write cut off by the kill may be there or not, never twice; nothing else may
 * be. Each restart must find every seat with the process it had. Set SEATD_EVIDENCE_FILE to keep the run's numbers.
 */

const SEATS = 16;
const KILLS = 3;
/** How long clients write between two kills, and after the last one. */
const LOAD_MS = 1500;
/** The pause a writer takes between two writes, so the load is paced rather than a flood. */
const WRITE_GAP_MS = 2;
/** A restart that takes longer than this to give every seat back is a recovery defect. */
const RECOVERY_LIMIT_MS = 10_000;
const TEST_MS = 120_000;
const NEWLINE = "\n";

interface Ledger {
  /** Why each write that threw did, once per reason: a kill cuts writes off, and the run names what it saw. */
  readonly thrown: Set<string>;
  /** Lines the daemon answered `ok` for, by seat. */
  readonly acknowledged: Map<string, Set<string>>;
  /** Lines whose write failed or was cut off by a kill, by seat: they may or may not have reached the program. */
  readonly uncertain: Map<string, Set<string>>;
  /** The seats a write was acknowledged for in each load window: before the first kill, and after each restart. */
  readonly windows: Map<number, Set<string>>;
  sent: number;
}

/** Where the run is: the load window writes are counted in, none while a kill and restart are under way. */
interface Load {
  isStopped: boolean;
  window: number | undefined;
}

function seatAt(index: number): string {
  return `load-${index}`;
}

function logOf(rig: HolderActivityRig, seat: string): string {
  return `${rig.home}/work/${seat}.lines`;
}

/** Each seat's program appends every line it reads to its own file, and prints nothing. */
async function launch(rig: HolderActivityRig): Promise<ReadonlyMap<string, number>> {
  const pids = new Map<string, number>();
  for (let index = 0; index < SEATS; index += 1) {
    const seat = seatAt(index);
    unwrap(
      await rig.host.spawn({
        seat,
        provider: "/bin/sh",
        extraArgs: [
          "-c",
          'stty -echo; while IFS= read -r line; do printf "%s\\n" "$line" >> "$1"; done',
          "sh",
          logOf(rig, seat),
        ],
        workDir: `${rig.home}/work`,
      }),
    );
    const status = unwrap(await rig.host.status(seat));
    const { pid } = status.process;
    if (pid === undefined) {
      throw new Error(`${seat} started no process`);
    }
    pids.set(seat, pid);
  }
  return pids;
}

function note<Key>(map: Map<Key, Set<string>>, seat: Key, line: string): void {
  const lines = map.get(seat) ?? new Set();
  lines.add(line);
  map.set(seat, lines);
}

/** One client's paced writes, round the seats, until the load stops. Every line is unique. */
async function writeUntil(rig: HolderActivityRig, ledger: Ledger, load: Load): Promise<void> {
  while (!load.isStopped) {
    const seat = seatAt(ledger.sent % SEATS);
    const line = `line-${ledger.sent}`;
    const { window } = load;
    ledger.sent += 1;
    try {
      const written = await rig.host.write({ seat, bytes: `${line}${NEWLINE}` });
      let kept = ledger.uncertain;
      if (written.ok) {
        kept = ledger.acknowledged;
      }
      note(kept, seat, line);
      // Counted only when the window it began in is still the one under way: no kill cut across it.
      if (written.ok && window !== undefined && window === load.window) {
        note(ledger.windows, window, seat);
      }
    } catch (error) {
      ledger.thrown.add(String(error));
      note(ledger.uncertain, seat, line);
    }
    await Bun.sleep(WRITE_GAP_MS);
  }
}

/** Lets the writers run for LOAD_MS, and on until every seat has taken a write in this window. */
async function loadWindow(ledger: Ledger, window: number): Promise<void> {
  await Bun.sleep(LOAD_MS);
  await until(
    async () => ledger.windows.get(window)?.size === SEATS || undefined,
    `a write taken by every seat in window ${window}`,
  );
}

/** How long a SIGKILL and restart take to give back every seat, with the process it had before. */
async function killAndRecover(rig: HolderActivityRig, pids: ReadonlyMap<string, number>): Promise<number> {
  const killedAt = performance.now();
  await rig.stopDaemon("SIGKILL");
  await rig.restart();
  for (const [seat, pid] of pids) {
    await until(async () => {
      const status = await rig.host.status(seat);
      return (status.ok && status.value.process.pid === pid && !status.value.process.hasExited) || undefined;
    }, `${seat} back with pid ${pid}`);
  }
  return performance.now() - killedAt;
}

async function linesOf(rig: HolderActivityRig, seat: string): Promise<readonly string[]> {
  const file = Bun.file(logOf(rig, seat));
  if (!(await file.exists())) {
    return [];
  }
  return (await file.text()).split(NEWLINE).filter((line) => line.length > 0);
}

/** Waits until every acknowledged line has reached its program, or the wait runs out. */
async function settledLines(rig: HolderActivityRig, ledger: Ledger): Promise<Map<string, readonly string[]>> {
  const read = async (): Promise<Map<string, readonly string[]>> => {
    const all = new Map<string, readonly string[]>();
    for (let index = 0; index < SEATS; index += 1) {
      all.set(seatAt(index), await linesOf(rig, seatAt(index)));
    }
    return all;
  };
  try {
    return await until(async () => {
      const all = await read();
      const isComplete = [...ledger.acknowledged].every(([seat, lines]) => {
        const seen = new Set(all.get(seat));
        return [...lines].every((line) => seen.has(line));
      });
      if (isComplete) {
        return all;
      }
    }, "every acknowledged line in its program's file");
  } catch (error) {
    // A line still missing is a loss the verdict names; the wait running out is not itself the failure.
    if (!(error instanceof Error && error.message.startsWith("Timed out"))) {
      throw error;
    }
    return await read();
  }
}

interface Verdict {
  readonly lost: string[];
  readonly duplicated: string[];
  readonly unknown: string[];
  uncertainArrived: number;
}

function countsOf(lines: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

/** One seat's file against what its writers were told: every line it read, and every acknowledged one it did not. */
function judgeSeat(verdict: Verdict, ledger: Ledger, seen: { seat: string; lines: readonly string[] }): void {
  const { seat, lines } = seen;
  const acknowledged = ledger.acknowledged.get(seat) ?? new Set();
  const uncertain = ledger.uncertain.get(seat) ?? new Set();
  const counts = countsOf(lines);
  for (const [line, count] of counts) {
    if (count > 1) {
      verdict.duplicated.push(`${seat}:${line}`);
    }
    if (uncertain.has(line)) {
      verdict.uncertainArrived += 1;
    } else if (!acknowledged.has(line)) {
      verdict.unknown.push(`${seat}:${line}`);
    }
  }
  verdict.lost.push(
    ...[...acknowledged].filter((line) => !counts.has(line)).map((line) => `${seat}:${line}`),
  );
}

function verdictOf(ledger: Ledger, all: ReadonlyMap<string, readonly string[]>): Verdict {
  const verdict: Verdict = { lost: [], duplicated: [], unknown: [], uncertainArrived: 0 };
  for (const [seat, lines] of all) {
    judgeSeat(verdict, ledger, { seat, lines });
  }
  return verdict;
}

async function keepEvidence(evidence: object): Promise<void> {
  const path = Bun.env.SEATD_EVIDENCE_FILE;
  if (path !== undefined && path.length > 0) {
    await Bun.write(path, `${JSON.stringify(evidence)}${NEWLINE}`);
  }
}

test(
  "a daemon killed under write load loses no acknowledged line, types none twice, and gives back every seat",
  async () => {
    const rig = await holderActivityRig();
    const load: Load = { isStopped: false, window: 0 };
    try {
      const pids = await launch(rig);
      const ledger: Ledger = {
        thrown: new Set(),
        acknowledged: new Map(),
        uncertain: new Map(),
        windows: new Map(),
        sent: 0,
      };
      const writing = writeUntil(rig, ledger, load);
      const recoveries: number[] = [];
      for (let kill = 0; kill < KILLS; kill += 1) {
        await loadWindow(ledger, kill);
        load.window = undefined;
        recoveries.push(await killAndRecover(rig, pids));
        load.window = kill + 1;
      }
      await loadWindow(ledger, KILLS);
      load.isStopped = true;
      await writing;
      const verdict = verdictOf(ledger, await settledLines(rig, ledger));
      const seatsWritten = Array.from(
        { length: KILLS + 1 },
        (_, window) => ledger.windows.get(window)?.size ?? 0,
      );
      const acknowledged = [...ledger.acknowledged.values()].reduce((sum, lines) => sum + lines.size, 0);
      await keepEvidence({
        seats: SEATS,
        kills: KILLS,
        sent: ledger.sent,
        acknowledged,
        uncertain: ledger.sent - acknowledged,
        uncertainArrived: verdict.uncertainArrived,
        lost: verdict.lost.length,
        duplicated: verdict.duplicated.length,
        unknown: verdict.unknown.length,
        seatsWrittenPerWindow: seatsWritten,
        recoveryMs: recoveries.map(Math.round),
        thrown: [...ledger.thrown],
      });
      // Every seat took writes in every window, the one after the last restart among them: a daemon that came back
      // refusing them would leave every later line uncertain, and pass the line checks with nothing to check.
      expect(seatsWritten).toEqual(Array.from({ length: KILLS + 1 }, () => SEATS));
      expect(verdict).toMatchObject({ lost: [], duplicated: [], unknown: [] });
      for (const recovery of recoveries) {
        expect(recovery).toBeLessThan(RECOVERY_LIMIT_MS);
      }
    } finally {
      load.isStopped = true;
      await rig.close();
    }
  },
  TEST_MS,
);
