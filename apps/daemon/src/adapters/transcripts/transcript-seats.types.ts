import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import type { SessionBindingRepository } from "#features/sessions/session-binding.repository.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ProcessObserver } from "./process-observation.adapter.ts";
import type {
  DayFoldersLayout,
  SeatProcess,
  StartOfProcess,
  TranscriptLocator,
  TranscriptLookup,
} from "./transcript-locator.adapter.ts";

export interface TranscriptAdapterDeps {
  readonly sessionBindings?: SessionBindingRepository;
  readonly processObserver: ProcessObserver;
  readonly homeDir: string;
  readonly logger?: Logger | undefined;
  persistBoundSession?(
    seat: SeatName,
    choice: {
      readonly sessionId: string | undefined;
      readonly expectedSessionId: string | undefined;
      readonly template: string;
    },
  ): void;
  getDeclaration(seat: SeatName):
    | {
        readonly provider: string;
        readonly bindingTemplate?: string;
        readonly workDir: string;
        readonly harnessSessionId?: string;
        readonly launchEnv?: Readonly<Record<string, string>>;
      }
    | undefined;
  /**
   * Where the harness a provider names keeps its transcripts, and in which format; undefined for a
   * provider whose transcripts the daemon does not read. The root answers it from the harness profiles.
   */
  layoutOf(provider: string, launchEnv?: Readonly<Record<string, string>>): TranscriptLayout | undefined;
  /** Immutable environment of the actual launch, including after holder adoption. */
  getLaunchEnv?(seat: SeatName): Readonly<Record<string, string>> | undefined;
  /**
   * The seat's running process (docs/cli-reference.md §8). A live `processRecords` process's own record
   * names the session it is in now, ahead of a pinned one; a `dayFolders` process's start finds the
   * rollout it began when no pinned one is on disk. Absent, or undefined for a seat, only a pinned
   * session names one.
   */
  getProcess?(seat: SeatName): SeatProcess | undefined;
  /**
   * Every seat process the daemon knows that a rollout could belong to: each running one, and each that
   * exited within reach of one still running, with where each works. A rollout found from a seat's
   * process start may have been begun by any other process that files its rollouts in the same folders,
   * working in the same workDir and started at nearly the same time, and a pin may be shared, so each
   * answer is compared against theirs, and a rollout two would claim is neither one's
   * (docs/cli-reference.md §8). A listing that throws makes every `dayFolders` answer unknown. Absent, no
   * process is compared.
   */
  listSeatProcesses?(): readonly KnownSeatProcess[];
  /**
   * Told the session a seat runs, with the process that runs it, so the daemon records it on the declaration that
   * process was launched from, or on the seat's own when the daemon took the process over, and on no other
   * (docs/cli-reference.md §2.3). A `dayFolders` seat's is told whenever its
   * own rollout is found from its process start, the one match no other known seat process also finds; the rollout is
   * looked for where the process works, which a declaration changed since no longer says, and the id is the one the
   * rollout's `session_meta` names. A `processRecords` seat's is told when its process's own record first names a
   * session other than the declaration's, and again each time the record names another, so a resume after the process
   * is gone continues what it ran, never what its launch resumed. Neither is told while the declaration already names
   * that session. Absent, nothing is recorded.
   */
  recordRunningSession?(
    seat: SeatName,
    sessionId: string,
    process: { readonly pid: number; readonly startedAtMs: number },
  ): void;
}

export interface BoundSessionChoice {
  readonly sessionId: string | undefined;
  readonly expectedSessionId: string | undefined;
  readonly template: string;
}

/**
 * Where a seat process may have begun a transcript, as the root reads it from the process's launch with
 * the profile its executable belongs to (docs/harness-profiles.md section 4).
 */
export interface ProcessPlace {
  readonly launchEnv?: Readonly<Record<string, string>>;
  /** The provider of the profile the process's executable belongs to; undefined when it is no profile's. */
  readonly provider: string | undefined;
  /** The directory the process works in; undefined when its launch lets it work anywhere. */
  readonly workDir: string | undefined;
}

/** A process the daemon started for a seat, where it works, and whether it still runs. */
export interface KnownSeatProcess {
  readonly seat: SeatName;
  readonly process: SeatProcess;
  /**
   * Where the process works, read from what it was launched as. A declaration is a template that can
   * change while the process runs on, or after it exits, so only this says which harness the process
   * runs and where. Undefined when the daemon cannot say, as for a process an earlier run started: that
   * one may have run any harness in any workDir.
   */
  readonly place: ProcessPlace | undefined;
  /** Until the process's own exit is seen. An episode can end while its process runs on. */
  readonly isRunning: boolean;
  /**
   * When the daemon saw the process exit; absent while it runs, or when its exit was never seen, as for
   * a process an earlier run started. A process cannot have begun a rollout after it exited.
   */
  readonly exitedAtMs?: number;
  /**
   * The session the process's own launch runs it in, read from the arguments it was launched with, as a
   * resume names it (docs/harness-profiles.md section 4.1). Never inferred from its seat's declaration,
   * which may pin a session a process started otherwise never runs. Absent when the launch names none it
   * is sure to run, or the daemon cannot say what it was launched as.
   */
  readonly launchedSessionId?: string;
}

/**
 * Where a process may have begun a rollout a `dayFolders` seat could take: in a directory, anywhere, or
 * nowhere, when the process runs no harness that files rollouts in a folder the seat's are looked for
 * in. With a place comes the layout its rollouts are looked for in: its harness's own, or the seat's for
 * a process the daemon cannot say was launched as what.
 */
export type RolloutPlace =
  | { readonly kind: "at"; readonly workDir: string; readonly layout: DayFoldersLayout }
  | { readonly kind: "anywhere"; readonly layout: DayFoldersLayout }
  | { readonly kind: "nowhere" };

/** The rollout a `dayFolders` seat resolves to, the session it holds when that is known, and whose start found it. */
export interface FoundRollout {
  readonly path: string;
  readonly sessionId: string | undefined;
  /** The seat process whose start found the rollout; undefined when the seat's pin named it. */
  readonly process: SeatProcess | undefined;
}

/** Another seat process, and what it could have written of the rollouts the seat's process looks in. */
export interface RolloutContender {
  /**
   * The session it is bound to, whether it still runs, and where that session's rollout is looked for:
   * the folders the seat's process looks in, and its harness's own. That rollout on disk is the one
   * rollout the process could have written.
   */
  readonly session:
    | { readonly lookup: TranscriptLookup; readonly layout: DayFoldersLayout; readonly isRunning: boolean }
    | undefined;
  /**
   * The start it could have begun a rollout from, in the folders and the directory it could have begun
   * one in; undefined when no rollout the seat's process can find could be one it began.
   */
  readonly start: StartOfProcess | undefined;
}

/**
 * The processes a `dayFolders` seat's rollout is compared against, and where the seat's own process may
 * have begun its rollout; unknown when they cannot be listed.
 */
export type RolloutNeighbours =
  | {
      readonly kind: "known";
      readonly contenders: readonly RolloutContender[];
      readonly ownPlace: RolloutPlace;
    }
  | { readonly kind: "unknown" };

/** What one adapter's rollout lookups share: its dependencies, its locator, and what it remembers between looks. */
export interface RolloutState {
  readonly deps: TranscriptAdapterDeps;
  readonly locator: TranscriptLocator;
  /** A pinned rollout never moves, so its path is remembered by the folders and the session; this bounds the memory. */
  readonly rolloutPaths: Map<string, string>;
  /**
   * The session each process's own start found and took, kept by the process and never by its seat,
   * whose declaration changes under it (docs/harness-profiles.md section 4.1). With the session its launch
   * names, it is what binds a process to a session, while it runs and after it exits. Kept while the
   * daemon lists the process.
   */
  readonly sessionsOfProcesses: Map<string, string>;
  /**
   * By seat, the session the record a `processRecords` seat's process keeps last named, once it has named one. The
   * record is the truth of what the process runs; what its launch resumed is a guess for the moments before the record
   * exists, and this keeps the guess from answering for that process again (docs/cli-reference.md section 8).
   */
  readonly recordedSessions: Map<SeatName, RecordedSession>;
}

/** The session a seat process's own record last named, its transcript, and the session the seat stored then. */
export interface RecordedSession {
  readonly process: { readonly pid: number; readonly startedAtMs: number };
  readonly sessionId: string;
  readonly path: string;
  /** The seat's stored session when the record was read, which the record overrode: its launch's, until recorded. */
  readonly stored: string | undefined;
}

/** What a seat asks to be compared with its neighbours: the folders and directory it is declared in, and its process. */
export interface NeighbourOptions {
  readonly layout: DayFoldersLayout;
  readonly workDir: string;
  readonly own: SeatProcess | undefined;
}
