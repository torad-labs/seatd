import type { Clock } from "#kernel/clock.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { DeclarationRepository } from "./declaration.repository.ts";
import type { DeclarationRead, StoredDeclaration } from "./declaration.types.ts";
import { declare, getDeclaration, undeclare } from "./declarations-declare.service.ts";
import { type DrainResumeOptions, resumeAfterDrain } from "./declarations-drained.service.ts";
import type { DeclarationsFailure } from "./declarations-failure.service.ts";
import { recover } from "./declarations-recover.service.ts";
import { restart, resume } from "./declarations-resume.service.ts";
import { start } from "./declarations-start.service.ts";
import { type DeclarationsState, recordRunningSession } from "./declarations-state.service.ts";
import type {
  DeclareInput,
  DrainResumeResult,
  RecoverResult,
  ResumeInput,
  StartInput,
} from "./declarations-verbs.types.ts";
import type { HarnessRules } from "./harness-rules.port.ts";
import type { LiveSessionRegistry } from "./live-session-registry.port.ts";
import type { RunningSessionPort } from "./running-session.port.ts";
import type { SeatControl, SeatStartOutcome } from "./seat-control.port.ts";

const NO_LIVE_SESSION_REGISTRY: LiveSessionRegistry = {
  holderOf: (): undefined => undefined,
};

export type { DeclarationsFailure } from "./declarations-failure.service.ts";
export type {
  DeclareInput,
  DrainResumeResult,
  RecoverResult,
  ResumeInput,
  StartInput,
} from "./declarations-verbs.types.ts";

export interface DeclarationsService {
  declare(
    input: DeclareInput,
  ): Result<{ readonly seat: SeatName; readonly isUpdated: boolean }, DeclarationsFailure>;
  undeclare(
    seatRaw: string,
  ): Result<{ readonly seat: SeatName; readonly isRemoved: boolean }, DeclarationsFailure>;
  /** Every stored row, a damaged one as a failed read so it is seen and never dropped. */
  listDeclarations(): readonly DeclarationRead[];
  get(seatRaw: string): Result<StoredDeclaration, DeclarationsFailure>;
  start(input: StartInput): Promise<Result<SeatStartOutcome, DeclarationsFailure>>;
  resume(input: ResumeInput): Promise<Result<SeatStartOutcome, DeclarationsFailure>>;
  restart(input: ResumeInput): Promise<Result<SeatStartOutcome, DeclarationsFailure>>;
  recover(): Promise<RecoverResult>;
  /**
   * Resumes in its own session each of `seats`, the seats a graceful drain stopped, one after another
   * (docs/cli-reference.md section 2.5). A seat with no session of its own recorded, one running again, one
   * undeclared since are left as they are, and one whose harness never resumes a session restarts from its
   * declaration. With `canResumeConversations` false, every seat whose harness does resume one is left stopped
   * (`SEATD_RESUME_AFTER_DRAIN` off). It never rejects.
   */
  resumeAfterDrain(seats: readonly SeatName[], options?: DrainResumeOptions): Promise<DrainResumeResult>;
  /**
   * Records the session a live seat's process was found running on disk, so its declaration names the
   * session it last ran and a resume continues it (§3.3). The daemon calls it when a seat's own session is found:
   * from its process start, for a harness whose start pins none, or from its process's own record. It is recorded
   * only for the seat's own process: the newest this service started for the seat, onto the row it was launched
   * from, as the spawn's own session is, or one the daemon took over after a restart, begun before this service,
   * onto the seat's row. Not for a process the host's spawn verb started in this run, and not once a declare changed
   * a field of the row other than the session since the process began: a row declared again with only another
   * session takes the session the process runs, which is what ran. An id that is not a plain file name is never stored, a row removed meanwhile
   * stays removed, and a damaged one is left as it is.
   */
  recordRunningSession(
    seat: SeatName,
    sessionId: string,
    process: { readonly pid: number; readonly startedAtMs: number },
  ): void;
}

export interface DeclarationsServiceDeps {
  readonly repository: DeclarationRepository;
  readonly seats: SeatControl;
  readonly clock: Clock;
  /** Mints the session id a fresh start pins its seat to, for a harness that pins one (§3.3). */
  readonly ids: IdSource;
  /** The session a live seat runs now, which restart asks for before it stops a seat whose harness asks (§3.3). */
  readonly runningSessions: RunningSessionPort;
  /** What each provider's harness is: its sessions, wake text and endpoint (docs/harness-profiles.md). */
  readonly harnesses: HarnessRules;
  /** The live external holders a resume must refuse. Absent only in focused feature tests. */
  readonly sessionRegistry?: LiveSessionRegistry | undefined;
  /** Where a wake that could not be written is reported; the verb's answer only says it was not sent. */
  readonly logger: Logger;
  /** Removing a declaration also cancels any durable automatic restoration of it. */
  cancelRecovery?(seat: SeatName): void;
  /** The longest name a new seat may have under the daemon's root, as its inbox socket allows; absent, 64 bytes. */
  readonly nameMaxBytes?: number | undefined;
}

export function createDeclarationsService(deps: DeclarationsServiceDeps): DeclarationsService {
  const state: DeclarationsState = {
    ...deps,
    sessionRegistry: deps.sessionRegistry ?? NO_LIVE_SESSION_REGISTRY,
    launchedRows: new Map(),
    declaredAnew: new Set(),
    recordedSessions: new Set(),
    runStartedAt: deps.clock.now(),
  };

  return {
    declare: (input: DeclareInput) => declare(state, input),
    undeclare: (seatRaw: string): ReturnType<DeclarationsService["undeclare"]> => {
      const removed = undeclare(state, seatRaw);
      if (removed.ok) {
        deps.cancelRecovery?.(removed.value.seat);
      }
      return removed;
    },
    listDeclarations: (): readonly DeclarationRead[] => state.repository.list(),
    get: (seatRaw: string) => getDeclaration(state, seatRaw),
    start: (input: StartInput) => start(state, input),
    resume: (input: ResumeInput) => resume(state, input),
    restart: (input: ResumeInput) => restart(state, input),
    recover: (): Promise<RecoverResult> => recover(state),
    resumeAfterDrain: (
      seats: readonly SeatName[],
      options?: DrainResumeOptions,
    ): Promise<DrainResumeResult> => resumeAfterDrain(state, seats, options),
    recordRunningSession: (
      seat: SeatName,
      sessionId: string,
      process: { readonly pid: number; readonly startedAtMs: number },
    ): void => {
      recordRunningSession(state, seat, { sessionId, process });
    },
  };
}
