import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { ManagedLaunch, ManagedReply, ManagedRequest } from "@seatd/protocol/managed-pipes";
import type { ActionKey, ActionReceipt, PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { TerminalTurnReading } from "@seatd/protocol/terminal-turn";
import type { TerminalTurnRules } from "#features/harnesses/harness.types.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import type { SeatScopes } from "#features/seats/seat-scopes.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { ClientPrincipal } from "#kernel/principal.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";

type Launch = Extract<ManagedRequest, { op: "launch" }>;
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
  origin(id: string): Registration | undefined;
  openLaunches(): readonly Registration[];
  saveLaunch(record: Registration): void;
  canHandover(record: Registration, drainId: string): boolean;
  bundle(id: string): Reservation | undefined;
  reserve(record: Reservation): void;
  release(record: Reservation): void;
  fenceMissing(owner: string, bundle: string): void;
  isFenced(owner: string, bundle: string): boolean;
  slot(id: string): string | undefined;
  reserved(): number;
}
interface ManagedIo {
  readonly root: string;
  dispatchId(work: string): string;
  readonly env: Readonly<Record<string, string>>;
  readonly ids: IdSource;
  readonly facts: ProcessFacts;
  readonly membership: ContainmentMembership;
  readonly scopes: SeatScopes;
  readonly logger: Logger;
  usage(record: Registration, prior?: string): { stamp: string; rows: readonly JsonValue[] } | undefined;
  watchUsage(record: Registration, changed: (error?: unknown) => void): () => void;
  /**
   * Why the session cannot start with the launcher installed here, if it cannot. `hasGroupedTerminal`: the launcher
   * has to start the session's terminal in the session's group.
   */
  launcherProblem(session: { readonly hasGroupedTerminal: boolean }): Promise<string | undefined>;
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
  start(record: Registration, spec: ProcessSpec): { pid: number; exited: Promise<number> };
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
  ManagedDelivery,
  ManagedIo,
  ManagedStore,
  Measured,
  MeterAttempt,
  Registration,
  Reservation,
};
