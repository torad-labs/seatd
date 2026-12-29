import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { hostObserver } from "./_process-scope-fixtures.ts";
import { layoutOf, placeOf, type TranscriptAdapter } from "./_transcript-locator-fixtures.ts";
import { PROCESS_START_MS, SECOND_MS } from "./_transcript-moments.ts";
import { codexRoot, writeRollout } from "./_transcript-rollouts.ts";
import { TABLE_PIN_START_MS } from "./_transcript-table-rows.ts";
import {
  createTranscriptAdapter,
  type KnownSeatProcess,
  type TranscriptAdapterDeps,
} from "./transcript.adapter.ts";

/*
 * The timelines of two seats in one workDir, under the rule of docs/harness-profiles.md section 4.1. Seat
 * builder-a's process A starts at T. Seat builder-b's process B starts at T+10 and begins RB at T+12. A exits at
 * T+20, and B is looked at after. RB lies in A's window and before A's exit, so only a session A was bound to, by
 * its own launch or its own start, leaves RB to B. A's seat's declaration never binds A: the host's spawn verb
 * starts A fresh under a declaration that pins a session, and a declaration can be removed or declared again while A
 * runs.
 */

const EARLIER_SEAT = "builder-a";
const LATER_SEAT = "builder-b";
const KNOWN_WORK_DIR = "/home/m/shared-checkout";

/** Where on the timeline, in ms after T, each thing of the scenario happens. */
const EARLIER_OWN_BEGUN_AFTER_START_MS = 11_000;
const LATER_ROLLOUT_BEGUN_AFTER_START_MS = 12_000;
const EARLIER_EXIT_AFTER_START_MS = 20_000;
const RESTART_AFTER_START_MS = 30_000;
const RESTARTED_ROLLOUT_BEGUN_AFTER_START_MS = 31_000;

interface KnownSessionProcess {
  readonly seat: string;
  readonly process: { readonly pid: number; readonly startedAtMs: number };
  readonly launchedSessionId: string | undefined;
  isRunning: boolean;
  exitedAtMs: number | undefined;
}

/**
 * How A was launched: fresh, beginning RA at T+1; resuming RA, begun a week before, which its seat
 * pins; or fresh under its seat's pin of RA, begun a week before, as the host's spawn verb starts it.
 */
type EarlierLaunch = "fresh" | "resuming RA" | "fresh under a pin of RA";

/** What the daemon root keeps for the two seats: the pins their declarations hold, and the process log. */
interface KnownSessionState {
  readonly pins: Map<string, string>;
  readonly undeclared: Set<string>;
  readonly processes: KnownSessionProcess[];
}

/** The scenario the tests drive, and the pins the daemon holds as it goes. */
interface KnownSessionWorld {
  readonly pins: Map<string, string>;
  readonly rolloutA: string;
  lookAt(seat: string): string | undefined;
  /** A's seat's declaration is removed while A runs on. */
  undeclareEarlier(): void;
  /** A begins a session of its own at T+11, as one started fresh under a pin does with its first turn. */
  writeEarlierOwn(): string;
  /** B starts at T+10, and begins RB at T+12. */
  startLater(): string;
  /** A's exit, seen at T+20. */
  exitEarlier(): void;
  /** A's seat starts again at T+30, as A2, and A2 begins a session of its own, which its seat then pins. */
  restartEarlier(): string;
  /** A's seat is resumed at T+30 into RA's session, as A2, launched resuming it. */
  resumeEarlier(): void;
}

function processOf(
  seat: string,
  options: {
    readonly pid: number;
    readonly startedAtMs: number;
    readonly launchedSessionId?: string | undefined;
  },
): KnownSessionProcess {
  return {
    seat,
    process: { pid: options.pid, startedAtMs: options.startedAtMs },
    launchedSessionId: options.launchedSessionId,
    isRunning: true,
    exitedAtMs: undefined,
  };
}

function declarationOf(
  state: KnownSessionState,
  seat: SeatName,
): ReturnType<TranscriptAdapterDeps["getDeclaration"]> {
  if (state.undeclared.has(seat)) {
    return undefined;
  }
  const declaration: { provider: string; workDir: string; harnessSessionId?: string } = {
    provider: "codex",
    workDir: KNOWN_WORK_DIR,
  };
  const pin = state.pins.get(seat);
  if (pin !== undefined) {
    declaration.harnessSessionId = pin;
  }
  return declaration;
}

function listingOf(processes: readonly KnownSessionProcess[]): KnownSeatProcess[] {
  return processes.map((entry): KnownSeatProcess => {
    const known: { exitedAtMs?: number; launchedSessionId?: string } = {};
    if (entry.exitedAtMs !== undefined) {
      known.exitedAtMs = entry.exitedAtMs;
    }
    if (entry.launchedSessionId !== undefined) {
      known.launchedSessionId = entry.launchedSessionId;
    }
    return {
      seat: seatNamed(entry.seat),
      process: entry.process,
      place: placeOf("codex", KNOWN_WORK_DIR),
      isRunning: entry.isRunning,
      ...known,
    };
  });
}

/** The two seats over one checkout, wired as the daemon root wires the adapter; a recorded session lands on the pins when sessions are recorded. */
function adapterOver(homeDir: string, state: KnownSessionState, isRecorded: boolean): TranscriptAdapter {
  return createTranscriptAdapter({
    processObserver: hostObserver(),
    homeDir,
    layoutOf,
    getDeclaration: (seat: SeatName) => declarationOf(state, seat),
    getProcess: (seat: SeatName) =>
      state.processes.find((entry) => entry.seat === seat && entry.isRunning)?.process,
    listSeatProcesses: () => listingOf(state.processes),
    recordRunningSession: (seat: SeatName, sessionId: string): void => {
      if (isRecorded) {
        state.pins.set(seat, sessionId);
      }
    },
  });
}

/** When RA was begun: a week before for a session A resumes or is pinned to, and at T+1 for one it begins itself. */
function earlierRolloutBegunAt(launch: EarlierLaunch): number {
  if (launch === "fresh") {
    return PROCESS_START_MS + SECOND_MS;
  }
  return TABLE_PIN_START_MS;
}

function launchedSessionOf(launch: EarlierLaunch): "ra" | undefined {
  if (launch === "resuming RA") {
    return "ra";
  }
  return undefined;
}

/** Only A runs, pinned to RA when it was launched resuming it or under its pin. */
function initialStateOf(launch: EarlierLaunch): KnownSessionState {
  const state: KnownSessionState = {
    pins: new Map<string, string>(),
    undeclared: new Set<string>(),
    processes: [
      processOf(EARLIER_SEAT, {
        pid: 7101,
        startedAtMs: PROCESS_START_MS,
        launchedSessionId: launchedSessionOf(launch),
      }),
    ],
  };
  if (launch !== "fresh") {
    state.pins.set(EARLIER_SEAT, "ra");
  }
  return state;
}

/**
 * The two seats over one checkout, as the daemon root wires the adapter: each seat's pin is what its
 * declaration holds, a recorded session lands there when sessions are recorded, and the listing is the
 * seat process log's, with the session each process's launch names. Only A runs at first.
 */
function knownSessionWorld(
  homeDir: string,
  options: { readonly isRecorded: boolean; readonly launch: EarlierLaunch },
): KnownSessionWorld {
  const rolloutA = writeRollout({
    root: codexRoot(homeDir),
    sessionId: "ra",
    cwd: KNOWN_WORK_DIR,
    startedAtMs: earlierRolloutBegunAt(options.launch),
  });
  const state = initialStateOf(options.launch);
  const adapter = adapterOver(homeDir, state, options.isRecorded);
  const write = (sessionId: string, atMs: number): string =>
    writeRollout({
      root: codexRoot(homeDir),
      sessionId,
      cwd: KNOWN_WORK_DIR,
      startedAtMs: PROCESS_START_MS + atMs,
    });
  return {
    pins: state.pins,
    rolloutA,
    lookAt: (seat: string): string | undefined => adapter.locate(seatNamed(seat))?.path,
    undeclareEarlier: (): void => {
      state.undeclared.add(EARLIER_SEAT);
      state.pins.delete(EARLIER_SEAT);
    },
    writeEarlierOwn: (): string => write("qa", EARLIER_OWN_BEGUN_AFTER_START_MS),
    startLater: (): string => {
      state.processes.push(
        processOf(LATER_SEAT, { pid: 7102, startedAtMs: PROCESS_START_MS + 10 * SECOND_MS }),
      );
      return write("rb", LATER_ROLLOUT_BEGUN_AFTER_START_MS);
    },
    exitEarlier: (): void => {
      const [earlier] = state.processes;
      if (earlier !== undefined) {
        earlier.isRunning = false;
        earlier.exitedAtMs = PROCESS_START_MS + EARLIER_EXIT_AFTER_START_MS;
      }
    },
    restartEarlier: (): string => {
      state.processes.push(
        processOf(EARLIER_SEAT, { pid: 7103, startedAtMs: PROCESS_START_MS + RESTART_AFTER_START_MS }),
      );
      state.pins.set(EARLIER_SEAT, "ra2");
      return write("ra2", RESTARTED_ROLLOUT_BEGUN_AFTER_START_MS);
    },
    resumeEarlier: (): void => {
      state.processes.push(
        processOf(EARLIER_SEAT, {
          pid: 7103,
          startedAtMs: PROCESS_START_MS + RESTART_AFTER_START_MS,
          launchedSessionId: "ra",
        }),
      );
      state.pins.set(EARLIER_SEAT, "ra");
    },
  };
}

export type { EarlierLaunch, KnownSessionWorld };
export { EARLIER_SEAT, knownSessionWorld, LATER_SEAT };
