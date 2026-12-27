import type { SeatName } from "#kernel/seat-name.ts";
import { resolveTranscriptLayout } from "./transcript-layout.adapter.ts";
import {
  createFolderMatcher,
  createWorkDirMatcher,
  type DayFoldersLayout,
  SESSION_START_REACH_MS,
  type SeatProcess,
  type StartOfProcess,
} from "./transcript-locator.adapter.ts";
import type {
  KnownSeatProcess,
  NeighbourOptions,
  ProcessPlace,
  RolloutContender,
  RolloutNeighbours,
  RolloutPlace,
  RolloutState,
  TranscriptAdapterDeps,
} from "./transcript-seats.types.ts";

/** A process that began no rollout where the seat's are looked for. */
const NOWHERE: RolloutPlace = { kind: "nowhere" };

/** The folders a process's rollouts are looked for in, and whether another harness's folders meet them. */
interface FolderLook {
  readonly layout: DayFoldersLayout;
  sharesFolder(other: DayFoldersLayout): boolean;
}

/** The seat whose rollout is looked for, the process it runs, and the folders its declaration names. */
interface OwnProcess {
  readonly seat: SeatName;
  readonly own: SeatProcess | undefined;
  readonly layout: DayFoldersLayout;
}

/** What each other process is compared against: where the seat's own process looks, and works. */
interface ContenderFrame {
  readonly own: SeatProcess | undefined;
  readonly lookedIn: FolderLook;
  readonly workDir: string;
  isSameWorkDirAsSeat(other: string): boolean;
}

/** One process of one seat: a pid is reused, a pid and its start are not. */
function processKeyOf(seat: SeatName, process: SeatProcess): string {
  return `${seat}\0${process.pid}\0${process.startedAtMs}`;
}

/** The folders of both layouts, the first's first: one layout when the second adds none. */
function foldersOfBoth(first: DayFoldersLayout, second: DayFoldersLayout): DayFoldersLayout {
  const added = second.roots.filter((root) => !first.roots.includes(root));
  if (added.length === 0) {
    return first;
  }
  return { format: "dayFolders", roots: [...first.roots, ...added] };
}

/** The day folders a process's harness files its rollouts in; undefined when it files none in day folders, or the daemon cannot say what it runs. */
function dayFoldersOf(
  deps: TranscriptAdapterDeps,
  place: ProcessPlace | undefined,
): DayFoldersLayout | undefined {
  if (place?.provider === undefined) {
    return undefined;
  }
  const its = resolveTranscriptLayout(deps.layoutOf(place.provider, place.launchEnv), {
    homeDir: deps.homeDir,
    env: place.launchEnv,
  });
  if (its?.format === "dayFolders") {
    return its;
  }
  return undefined;
}

/**
 * Where a process may have begun a rollout the seat could take, given the folders the seat's are looked
 * for in: anywhere, in every one of those folders, when the daemon cannot say what it was launched as;
 * nowhere when its harness files rollouts in none of them; else where it works, which is anywhere when
 * its launch lets it choose, in its harness's own folders.
 */
function rolloutPlaceOf(
  deps: TranscriptAdapterDeps,
  place: ProcessPlace | undefined,
  seat: FolderLook,
): RolloutPlace {
  if (place === undefined) {
    return { kind: "anywhere", layout: seat.layout };
  }
  const its = dayFoldersOf(deps, place);
  if (its === undefined || !seat.sharesFolder(its)) {
    return NOWHERE;
  }
  if (place.workDir === undefined) {
    return { kind: "anywhere", layout: its };
  }
  return { kind: "at", workDir: place.workDir, layout: its };
}

/** Every seat process the daemon knows; undefined when the listing throws, which leaves every answer unknown. */
function listKnownProcesses(deps: TranscriptAdapterDeps): readonly KnownSeatProcess[] | undefined {
  try {
    return deps.listSeatProcesses?.() ?? [];
  } catch (error) {
    deps.logger?.warn("listing known seat processes failed", { error });
    return undefined;
  }
}

function isOwnProcess(seat: OwnProcess, other: KnownSeatProcess): boolean {
  const { own } = seat;
  return (
    other.seat === seat.seat &&
    (own === undefined || (other.process.pid === own.pid && other.process.startedAtMs === own.startedAtMs))
  );
}

function ownPlaceOf(
  deps: TranscriptAdapterDeps,
  seat: OwnProcess,
  known: readonly KnownSeatProcess[],
): RolloutPlace {
  if (seat.own === undefined) {
    return { kind: "anywhere", layout: seat.layout };
  }
  return rolloutPlaceOf(deps, known.find((other) => isOwnProcess(seat, other))?.place, {
    layout: seat.layout,
    sharesFolder: createFolderMatcher(deps.homeDir, seat.layout),
  });
}

/** A process the daemon no longer lists is forgotten, with the session its start found. */
function forgetUnlisted(sessionsOfProcesses: Map<string, string>, known: readonly KnownSeatProcess[]): void {
  const listedKeys = new Set(known.map((other) => processKeyOf(other.seat, other.process)));
  for (const key of sessionsOfProcesses.keys()) {
    if (!listedKeys.has(key)) {
      sessionsOfProcesses.delete(key);
    }
  }
}

/** Whether the process started close enough to the seat's own for one rollout to lie in both their windows. */
function isInReach(own: SeatProcess | undefined, other: KnownSeatProcess): boolean {
  return own === undefined || Math.abs(other.process.startedAtMs - own.startedAtMs) <= SESSION_START_REACH_MS;
}

/** When the daemon saw the process exit; undefined while it runs, or when its exit was never seen. */
function exitOf(other: KnownSeatProcess): number | undefined {
  if (other.isRunning) {
    return undefined;
  }
  return other.exitedAtMs;
}

/** The start another process could have begun a rollout from where the seat's process looks; undefined when it could not. */
function startOfContender(
  state: RolloutState,
  frame: ContenderFrame,
  other: KnownSeatProcess,
): StartOfProcess | undefined {
  const place = rolloutPlaceOf(state.deps, other.place, frame.lookedIn);
  if (place.kind === "nowhere" || !isInReach(frame.own, other)) {
    return undefined;
  }
  if (place.kind === "at" && !frame.isSameWorkDirAsSeat(place.workDir)) {
    return undefined;
  }
  return {
    homeDir: state.deps.homeDir,
    layout: place.layout,
    process: other.process,
    workDir: workDirOf(place, undefined),
    exitedAtMs: exitOf(other),
  };
}

/** The session another process is bound to, by its launch or by its own start, and where that session's rollout is looked for. */
function sessionOfContender(
  state: RolloutState,
  frame: ContenderFrame,
  other: KnownSeatProcess,
): RolloutContender["session"] {
  const sessionId =
    state.sessionsOfProcesses.get(processKeyOf(other.seat, other.process)) ?? other.launchedSessionId;
  if (sessionId === undefined) {
    return undefined;
  }
  const its = dayFoldersOf(state.deps, other.place);
  if (its !== undefined && !createFolderMatcher(state.deps.homeDir, frame.lookedIn.layout)(its)) {
    return undefined;
  }
  return {
    lookup: { homeDir: state.deps.homeDir, workDir: frame.workDir, sessionId },
    layout: foldersOfBoth(
      frame.lookedIn.layout,
      dayFoldersOf(state.deps, other.place) ?? frame.lookedIn.layout,
    ),
    isRunning: other.isRunning,
  };
}

function contenderOf(
  state: RolloutState,
  frame: ContenderFrame,
  other: KnownSeatProcess,
): RolloutContender | undefined {
  const start = startOfContender(state, frame, other);
  const session = sessionOfContender(state, frame, other);
  if (start === undefined && session === undefined) {
    return undefined;
  }
  return { session, start };
}

function lookedInOf(ownPlace: RolloutPlace, layout: DayFoldersLayout): DayFoldersLayout {
  if (ownPlace.kind === "nowhere") {
    return layout;
  }
  return ownPlace.layout;
}

/** Every other process that could have written a rollout where the seat's process looks, in the order they are listed. */
function contendersOf(
  state: RolloutState,
  frame: ContenderFrame,
  processes: { readonly ownProcess: OwnProcess; readonly known: readonly KnownSeatProcess[] },
): RolloutContender[] {
  const contenders: RolloutContender[] = [];
  for (const other of processes.known) {
    if (!isOwnProcess(processes.ownProcess, other)) {
      const contender = contenderOf(state, frame, other);
      if (contender !== undefined) {
        contenders.push(contender);
      }
    }
  }
  return contenders;
}

/**
 * Where the seat's own process looks for the rollout its start began, and every other process the
 * daemon knows that could have written one there (docs/harness-profiles.md section 4.1). The folders the
 * process looks in, F, are those of the harness it was launched as, or the declaration's when the daemon
 * cannot say what it was launched as; it looks in none when its harness files rollouts in no folder the
 * declaration names. Another process contends when it is bound to a session, since a session names a
 * rollout wherever it lies, or when it could have begun a rollout from its start where the
 * seat's process looks: its harness files rollouts in day folders, which the rollout asked about shows
 * to meet F or not, it works in the directory the seat's process works in or may work in any, and it
 * started within reach. One the daemon cannot say was launched as what could have run any harness, so
 * it could have begun a rollout in every folder of F, in any directory. Where each process works and
 * what it runs are read from its launch, never from its seat's declaration now: a declaration is a
 * template, and one moved to another provider or workDir leaves its process running where it started,
 * or its exited process's rollout where it was begun. The seat's own earlier processes count too. A
 * process is bound to a session by its own launch, which a resume names, or by its own start, whose
 * rollout a look took as its seat's, the later of the two winning. Its seat's declaration never binds
 * it, running or exited: the host's spawn verb starts a fresh process under a declaration that pins
 * a session, a declaration can be removed or declared again while its process runs, and after an exit
 * it may name a later process's session.
 */
export function neighboursOf(
  state: RolloutState,
  seat: SeatName,
  query: NeighbourOptions,
): RolloutNeighbours {
  const known = listKnownProcesses(state.deps);
  if (known === undefined) {
    return { kind: "unknown" };
  }
  const { layout, own } = query;
  const ownProcess: OwnProcess = { seat, own, layout };
  const ownPlace = ownPlaceOf(state.deps, ownProcess, known);
  // Whether a contender's folders meet F is read from the very rollout it is asked about
  // (`couldHaveBegun`), so every harness filing day folders is placed here.
  const workDir = workDirOf(ownPlace, query.workDir);
  const frame: ContenderFrame = {
    own,
    lookedIn: { layout: lookedInOf(ownPlace, layout), sharesFolder: (): boolean => true },
    workDir,
    isSameWorkDirAsSeat: createWorkDirMatcher(workDir),
  };
  forgetUnlisted(state.sessionsOfProcesses, known);
  return { kind: "known", contenders: contendersOf(state, frame, { ownProcess, known }), ownPlace };
}

/** The directory a place works in, or `otherwise` when it is anywhere or nowhere. */
export function workDirOf<Otherwise>(place: RolloutPlace, otherwise: Otherwise): string | Otherwise {
  if (place.kind === "at") {
    return place.workDir;
  }
  return otherwise;
}

/** Binds the process to the session its own start found, which outlives the process's seat's declaration. */
export function rememberSessionOf(
  state: RolloutState,
  seat: SeatName,
  found: { readonly process: SeatProcess; readonly sessionId: string },
): void {
  state.sessionsOfProcesses.set(processKeyOf(seat, found.process), found.sessionId);
}
