import type { Read } from "@seatd/host/process-facts.port";
import type { ExactProcess, PidOnly, Presence } from "@seatd/host/process-signals.port";
import { parseProcessStart } from "@seatd/host/process-start";
import { ESCAPE_MARKER } from "./pipe-escape.policy.ts";
import { handoffFileOf, readyFileOf, readyRunOf, readyStartFileOf } from "./pipe-escape-handoff.policy.ts";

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
/** The start of that run's life, which its ready file carries beside its pid. */
const CHILD_START = 5_550_001;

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
  /** Pids the host does not answer for: whether a run still has one cannot be told. */
  readonly obscuredPids: Set<number>;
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
  /** Publishes the ready file as a build before the start file did: the pid alone, and no start beside it. */
  childPublishesEarlierReady(): void;
  /** Claims only after publication. A late claimant can lose. */
  childClaims(): boolean;
  /** Plays the run inside's process ending, waking whatever waits for its pid to go. */
  childEnds(): void;
  /** Whether the host says a run with `pid` is there. */
  presenceOf(pid: number): Presence;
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
    obscuredPids: new Set(),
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
    childPublishesReady: (): void => publishReady(recording, { hasStart: true }),
    childPublishesEarlierReady: (): void => publishReady(recording, { hasStart: false }),
    childClaims: (): boolean => {
      const dir = latestHandoffDirOf(recording);
      return recording.files.has(readyFileOf(dir)) && recording.files.delete(handoffFileOf(dir));
    },
    childEnds: (): void => {
      recording.livePids.delete(CHILD_PID);
      recording.gate.wakeTicks();
    },
    presenceOf: (pid: number): Presence => {
      if (recording.obscuredPids.has(pid)) {
        return "unknown";
      }
      if (recording.livePids.has(pid)) {
        return "alive";
      }
      return "gone";
    },
  };
  return recording;
}

/** The life the host says has `pid`: the run inside's, by its start, while it runs. */
function lifeIn(recording: Recording, pid: number): Read<ExactProcess> {
  const start = parseProcessStart(String(CHILD_START));
  if (recording.obscuredPids.has(pid) || start === undefined) {
    return { kind: "unreadable", reason: "the host does not answer for it" };
  }
  if (!recording.livePids.has(pid)) {
    return { kind: "absent" };
  }
  return { kind: "known", value: { pid, start } };
}

/** A ready file at `path` as a run writes it: the start beside it first, as this build does, or none, as one before. */
function writeReadyFiles(
  recording: Recording,
  ready: { readonly path: string; readonly pid: number; readonly start?: number | undefined },
): void {
  if (ready.start !== undefined) {
    recording.files.set(readyStartFileOf(ready.path, ready.pid), `${ready.start}\n`);
  }
  recording.files.set(ready.path, `${ready.pid}\n`);
}

/** The run inside publishes its ready file, with the start of its life beside it or, as a build before did, none. */
function publishReady(recording: Recording, how: { readonly hasStart: boolean }): void {
  const path = readyFileOf(latestHandoffDirOf(recording));
  const ready = { path, pid: CHILD_PID };
  if (how.hasStart) {
    writeReadyFiles(recording, { ...ready, start: CHILD_START });
    return;
  }
  writeReadyFiles(recording, ready);
}

/** The run a ready file at `path` names, read as the launcher reads it. */
function readyRunIn(recording: Recording, path: string): ExactProcess | PidOnly | undefined {
  return readyRunOf({
    readyText: recording.files.get(path),
    startTextOf: (pid: number): string | undefined => recording.files.get(readyStartFileOf(path, pid)),
    lifeOf: (pid: number): Read<ExactProcess> => lifeIn(recording, pid),
  });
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
export { CHILD_PID, readyRunIn, recordingOf, writeReadyFiles };
