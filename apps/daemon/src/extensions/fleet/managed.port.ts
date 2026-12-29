import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { ManagedLaunch, ManagedReply, ManagedRequest } from "@seatd/protocol/managed-pipes";
import type { ActionKey, ActionReceipt, PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { TerminalTurnReading } from "@seatd/protocol/terminal-turn";
import type { TerminalTurnRules } from "#features/harnesses/harness.types.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import type { SeatScopes } from "#features/seats/seat-scopes.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { LauncherRepository } from "#kernel/launcher.repository.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { ClientPrincipal } from "#kernel/principal.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";

type Launch = Extract<ManagedRequest, { op: "launch" }>;
/** Why a session cannot start with the launcher installed here. */
interface LauncherProblem {
  readonly reason: string;
  /** The launcher is not at fault: asking what it takes was cut off from outside, as when this daemon is stopped. */
  readonly isCutOff?: true;
}
interface Registration {
  readonly request: Launch;
  readonly owner: ClientPrincipal;
  readonly seat: SeatName;
  readonly source: string;
  readonly receipt: ManagedLaunch;
  /** The adapter the launcher was given, once it was: what a profile named then, whatever the profile says since. */
  readonly adapter?: string;
  readonly scope?: ScopeName;
  readonly pid?: number;
  readonly start?: string;
  readonly cancelling?: string;
  readonly lastWork?: string;
  readonly lastAdmission?: string;
  readonly canReuse?: boolean;
  /** Of a launch that comes back, once an episode of it was started. */
  readonly run?: LaunchRun;
}
/** The current episode of a launch that comes back, as it was started: what a later daemon proves its end by. */
interface LaunchRun {
  /** The host's boot it was started in, where the host tells. */
  readonly bootId?: string;
  readonly containment?: SeatScopes["containment"];
  /** Wall time in ms. */
  readonly at: number;
}
/** The program under a launcher, by the launcher's own record of it. */
interface ProgramRecord {
  /** Absent from the moment before it was started until it is known which process it is. */
  readonly pid?: number;
  readonly start?: string;
  /** A bridge of seatd's own stands in for the program, and its exit is not the program's. */
  readonly isBridge: boolean;
  /** How it ended, once the launcher saw it end. `isStopped`: after the launcher was told to stop. */
  readonly exit?: { readonly code?: number; readonly signal?: string; readonly isStopped: boolean };
}
interface Reservation {
  readonly owner: string;
  readonly receipt: ManagedReply<"reserve">;
}
type MeterAttempt = Readonly<{ id: string; attempt: number }>;
type Measured = JsonObject & { measurementId: string; workId: string; generation: number };
// The receiver owns actuation. This index must never enter the ordinary outbox's retry queue.
interface ManagedDelivery {
  readonly messageId: string;
  readonly launchKey: string;
  readonly source: string;
  readonly sender: string;
  readonly recipient: SeatName;
  readonly text: string;
  readonly idempotencyKey: string | null;
  readonly workId: string | null;
  readonly enqueuedAt: number;
  readonly updatedAt: number;
  readonly receipt:
    | Pick<ActionReceipt, "id" | "generation" | "seq" | "outcome" | "reason">
    | { id: string; generation: number; child: number; outcome: "pending"; seq: 0; reason?: never };
}
interface ManagedStore {
  delivery(messageId: string): ManagedDelivery | undefined;
  saveDelivery(row: ManagedDelivery): void;
  bindWork(record: Registration, task: MeterAttempt): void;
  measured(source: string, reading: Measured): MeterAttempt | undefined;
  workLaunch(task: MeterAttempt): Registration | undefined;
  launch(key: string): Registration | undefined;
  /** The launch whose current episode, or an earlier one, began as this seat episode. */
  origin(id: string): Registration | undefined;
  openLaunches(): readonly Registration[];
  /** An end of a launch's restoring is final here: what is saved over it keeps it. */
  saveLaunch(record: Registration): void;
  /** Puts `next`, a new episode, in the place of `prior`, which stays readable as an earlier one. */
  succeed(prior: Registration, next: Registration): void;
  /** The launch's lost episodes, the newest first. */
  earlier(launchKey: string): readonly Registration[];
  canHandover(record: Registration, drainId: string): boolean;
  bundle(id: string): Reservation | undefined;
  reserve(record: Reservation): void;
  release(record: Reservation): void;
  fenceMissing(owner: string, bundle: string): void;
  isFenced(owner: string, bundle: string): boolean;
  slot(id: string): string | undefined;
  reserved(): number;
}
interface ManagedRetry {
  run(): Promise<void>;
  stop(): void;
}
interface ManagedIo {
  readonly root: string;
  dispatchId(work: string): string;
  readonly env: Readonly<Record<string, string>>;
  readonly ids: IdSource;
  readonly facts: ProcessFacts;
  readonly launchers: LauncherRepository;
  readonly membership: ContainmentMembership;
  readonly scopes: SeatScopes;
  readonly logger: Logger;
  usage(record: Registration, prior?: string): { stamp: string; rows: readonly JsonValue[] } | undefined;
  watchUsage(record: Registration, changed: (error?: unknown) => void): () => void;
  /**
   * Why the session cannot start with the launcher installed here, if it cannot. `hasGroupedTerminal`: the launcher
   * has to start the session's terminal in the session's group. `isRestored`: it has to record its program.
   */
  launcherProblem(session: {
    readonly hasGroupedTerminal: boolean;
    readonly isRestored: boolean;
    readonly isScoped?: boolean;
  }): Promise<LauncherProblem | undefined>;
  /** Whether the episode's launcher has made its journal. */
  hasJournal(record: Registration): boolean;
  /** What the launcher of a launch that comes back recorded of its program. */
  program(record: Registration): ProgramRecord | undefined;
  /** Takes the place of the episode's journal, so that a launcher which has not begun by now never starts its program. */
  fence(record: Registration): void;
  /** Whether this run of a seat recorded its Done. */
  isDone(run: EpisodeId): boolean;
  /** The host's current boot, where the host tells. */
  bootId(): string | undefined;
  /** Whether the user's service manager is stopping as a whole, and would end anything started now. */
  isHostStopping(): Promise<boolean>;
  /** Runs `attempt` while the daemon serves, and again after growing waits while it says that something is left. */
  retrying(attempt: () => Promise<boolean>): ManagedRetry;
  /** The adapter the session asks for: its own, or the one its program's profile names, if any. */
  adapterOf(record: Registration): string | undefined;
  /** How the transcript of the program at `executable` ends a turn, when its harness profile says. */
  terminalRules(executable: string): TerminalTurnRules | undefined;
  terminalTurn(
    path: string,
    query: { readonly input: string; readonly ordinal: number; readonly rules: TerminalTurnRules },
  ): Omit<TerminalTurnReading, "reason" | "isUnsent"> | undefined;
  /** What the launcher said last on its own account. */
  lastWords(record: Registration): string | undefined;
  prepare(record: Registration): void;
  start(
    record: Registration,
    spec: ProcessSpec,
  ): {
    pid: number;
    exited: Promise<number>;
    admit?(): void;
    abort?(): void;
  };
  setWork(record: Registration, work: string | null): void;
  registration(
    record: Registration,
  ): { child: number; generation: number; isReady: boolean; hasEnded: boolean } | undefined;
  credential(directory: string): string;
  launcherPid(directory: string): number | undefined;
  exchange(
    record: Registration,
    request: { action: PipeAction } | { lookup: ActionKey },
  ): Promise<ActionReceipt | null>;
  history(
    record: Registration,
    id: string,
    options?: { matches(action: JsonValue | undefined): boolean },
  ): ActionReceipt | null;
}

export type {
  Launch,
  LauncherProblem,
  LaunchRun,
  ManagedDelivery,
  ManagedIo,
  ManagedRetry,
  ManagedStore,
  Measured,
  MeterAttempt,
  ProgramRecord,
  Registration,
  Reservation,
};
