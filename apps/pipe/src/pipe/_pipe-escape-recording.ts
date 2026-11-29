import { ESCAPE_MARKER } from "./pipe-escape.policy.ts";
import { handoffFileOf, readyFileOf } from "./pipe-escape-handoff.policy.ts";

/*
 * What the escape's service tests record as their fake edges are driven (`_pipe-escape-edge.ts` builds the deps
 * over it): the lines written, the runs spawned, the stops landed, the hand-off folder's files, and the gates a
 * test settles on its own schedule. The child can start, publish its pid, claim, and end separately, so a
 * stop can arrive in any gap and a late child can find whatever the launcher left behind.
 * `lookedAt` records what the escape consulted, in order; `signalEvents` records the guard and the watch's
 * release in theirs.
 */

/** The pid the fake run inside the service stands ready with, where a test's stops must land. */
const CHILD_PID = 9876;

interface SpawnedRun {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/** Lets tests advance a held runner and the ticks that wait for a live pid to go. */
interface Gate {
  readonly whenSpawned: Promise<void>;
  markSpawned(): void;
  hold(release: () => void): void;
  releaseSpawn(): void;
  parkTick(): Promise<void>;
  wakeTicks(): void;
}

function gateOf(): Gate {
  let markSpawn: (() => void) | undefined;
  let held: (() => void) | undefined;
  const ticks: (() => void)[] = [];
  return {
    whenSpawned: new Promise<void>((resolve) => {
      markSpawn = (): void => {
        resolve();
      };
    }),
    markSpawned: (): void => {
      if (markSpawn !== undefined) {
        markSpawn();
      }
    },
    hold: (release: () => void): void => {
      held = release;
    },
    releaseSpawn: (): void => {
      if (held !== undefined) {
        held();
      }
    },
    parkTick: (): Promise<void> =>
      new Promise<void>((resolve) => {
        ticks.push((): void => {
          resolve();
        });
      }),
    wakeTicks: (): void => {
      for (const wake of ticks.splice(0)) {
        wake();
      }
    },
  };
}

interface Recording {
  readonly lines: string[];
  readonly spawned: SpawnedRun[];
  readonly killed: { pid: number; signal: string }[];
  readonly lookedAt: string[];
  readonly signalEvents: string[];
  readonly markerClears: string[];
  readonly livePids: Set<number>;
  readonly files: Map<string, string>;
  readonly writtenHandoffs: { path: string; contents: string }[];
  readonly readyWrites: { path: string; pid: number }[];
  readonly createdDirs: string[];
  readonly removedDirs: string[];
  readonly restored: Record<string, string>[];
  readonly gate: Gate;
  capture(each: (signal: string) => void): () => void;
  send(signal: string): void;
  childStarts(): void;
  childPublishesReady(): void;
  /** Claims only after publication. A late claimant can lose. */
  childClaims(): boolean;
  /** Plays the run inside's process ending, waking whatever waits for its pid to go. */
  childEnds(): void;
}

function recordingOf(): Recording {
  let forward: ((signal: string) => void) | undefined;
  const recording: Recording = {
    lines: [],
    spawned: [],
    killed: [],
    lookedAt: [],
    signalEvents: [],
    markerClears: [],
    livePids: new Set(),
    files: new Map(),
    writtenHandoffs: [],
    readyWrites: [],
    createdDirs: [],
    removedDirs: [],
    restored: [],
    gate: gateOf(),
    capture: (each: (signal: string) => void): (() => void) => {
      forward = each;
      return (): void => {
        forward = undefined;
        recording.signalEvents.push("release");
      };
    },
    send: (signal: string): void => {
      if (forward !== undefined) {
        forward(signal);
      }
    },
    childStarts: (): void => {
      recording.livePids.add(CHILD_PID);
    },
    childPublishesReady: (): void => {
      recording.files.set(readyFileOf(latestHandoffDirOf(recording)), `${CHILD_PID}\n`);
    },
    childClaims: (): boolean => {
      const dir = latestHandoffDirOf(recording);
      return recording.files.has(readyFileOf(dir)) && recording.files.delete(handoffFileOf(dir));
    },
    childEnds: (): void => {
      recording.livePids.delete(CHILD_PID);
      recording.gate.wakeTicks();
    },
  };
  return recording;
}

/** The hand-off folder a spawn's environment names through the marker, or nothing when it names none. */
function handoffDirOf(env: Readonly<Record<string, string>>): string {
  for (const [name, value] of Object.entries(env)) {
    if (name === ESCAPE_MARKER) {
      return value;
    }
  }
  return "";
}

/** The folder the latest spawn handed its environment over in, where the run inside's events land. */
function latestHandoffDirOf(recording: Recording): string {
  const last = recording.spawned.at(-1);
  if (last === undefined) {
    return "";
  }
  return handoffDirOf(last.env);
}

export type { Recording, SpawnedRun };
export { CHILD_PID, recordingOf };
