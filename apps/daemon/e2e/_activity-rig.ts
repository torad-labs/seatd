import type { SeatdClient } from "@seatd/client/seatd-client";
import type { ActivityChange, SeatActivityHistory } from "@seatd/protocol/verb-activity-history";
import type { SimScript } from "#adapters/sim-backend/sim-backend.adapter.ts";
import { processStart } from "#adapters/transcripts/_sleeping-process.ts";
import type {
  ProcessObserver,
  ProcessOwner,
  ProcessWriters,
} from "#adapters/transcripts/process-observation.types.ts";
import type {
  SeatObservedProcess,
  SeatProcessObservation,
} from "#features/seats/seat-process-inspection.port.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";

/*
 * What the activity tests drive a test-root daemon's activity with. The process edge is a fake: a seat whose pid the
 * test marks busy is running, and any other sleeps in a wait status cannot resolve, so status reports it working or
 * unknown; a seat that exits is dead. Moving the manual clock one sweep on reads every seat as status does, and the
 * daemon records what changed, at that time.
 */

/** The daemon's sweep interval: moving the clock this far always fires one sweep. */
const SWEEP_MS = 5000;
/** How far the clock moves at a time over many minutes, well within the daemon's idle timeout for a connection. */
const STEP_MS = 60_000;
const POLL_MS = 20;
const POLLS = 250;

/** A sim seat holds no files the test reads. */
const NO_WRITERS: ProcessWriters = { kind: "unknown" };

/** Every sim seat's process keeps one start, which no program could have recorded. */
const SIM_START = processStart(1);

/** Every sim seat exits at the first write it is sent. */
const EXIT_AT_FIRST_WRITE: SimScript = {
  turns: [{ output: new TextEncoder().encode("bye\r\n"), exitCode: 0 }],
};

/** The process edge a test drives: it marks a seat's pid busy or asleep. */
interface ActivityEdge {
  readonly observer: ProcessObserver;
  busy(pid: number): void;
  asleep(pid: number): void;
}

/** A seat on one of the test's daemons. */
interface SeatOn {
  readonly on: BootedDaemon;
  readonly seat: string;
}

function activityEdge(): ActivityEdge {
  const running = new Set<number>();
  const runOf = (pid: number): "running" | "sleeping" => {
    if (running.has(pid)) {
      return "running";
    }
    return "sleeping";
  };
  return {
    observer: {
      observe: (owner: ProcessOwner): SeatProcessObservation => {
        const process: SeatObservedProcess = {
          pid: owner.pid,
          identity: SIM_START,
          run: runOf(owner.pid),
          cpuTicks: 0,
          tty: 0,
          hasTerminalInputWait: false,
          tasks: [String(owner.pid)],
          children: [],
        };
        return {
          kind: "known",
          sampledAt: Date.now(),
          coverage: "tree",
          scopeIdentity: undefined,
          processes: [process],
        };
      },
      revalidate: (): boolean => true,
      // The activity tests check no process against a seat.
      lineage: () => ({ kind: "unknown", sampledAt: Date.now(), reason: "the rig walks no lineage" }),
      writers: (): ProcessWriters => NO_WRITERS,
      // The rig's processes have no start a program could have recorded.
      startAs: (): undefined => undefined,
    },
    busy: (pid: number): void => {
      running.add(pid);
    },
    asleep: (pid: number): void => {
      running.delete(pid);
    },
  };
}

/** A seat's record as a client reads it. */
async function recordOf(client: SeatdClient, seat: string): Promise<SeatActivityHistory> {
  const [history] = unwrap(await client.activityHistory({ seat })).seats;
  if (history === undefined) {
    throw new Error(`no record for ${seat}`);
  }
  return history;
}

/** Moves the daemon's clock one sweep on, and waits until the seat's last change is the state named. */
async function sweepUntil(target: SeatOn, state: string): Promise<ActivityChange> {
  const { on, seat } = target;
  on.root.clock.advance(SWEEP_MS);
  for (let poll = 0; poll < POLLS; poll += 1) {
    const last = (await recordOf(on.host, seat)).changes.at(-1);
    if (last?.state === state) {
      return last;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`${seat} never showed ${state}: ${JSON.stringify(await recordOf(on.host, seat))}`);
}

/**
 * Moves the daemon's clock on by `minutes`, a minute at a time, reading the seat's record after each, as a client
 * that keeps reading does, so the host's connection is never idle long enough for the daemon to close it.
 */
async function passMinutes(target: SeatOn, minutes: number): Promise<void> {
  if (minutes <= 0) {
    return;
  }
  target.on.root.clock.advance(STEP_MS);
  await recordOf(target.on.host, target.seat);
  await passMinutes(target, minutes - 1);
}

export type { ActivityEdge, SeatOn };
export { activityEdge, EXIT_AT_FIRST_WRITE, passMinutes, recordOf, SWEEP_MS, sweepUntil };
