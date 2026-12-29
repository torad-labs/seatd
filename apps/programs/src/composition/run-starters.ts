/**
 * A program's own seat may drive the runs it starts, but not answer its parent's decisions or
 * supply its receipts. This is not confinement: confined children are refused at the socket.
 */
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { type SeatAction, type Starter, Starters } from "../adapters/sqlite/starters.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";

function startsRun(action: unknown): boolean {
  return action === "run" || action === "batch";
}

/** The requests that only read a run. Every other one changes it, or may. */
const READS: ReadonlySet<string> = new Set([
  "inspect",
  "show",
  "list",
  "inventory",
  "cursors",
  "replay",
  "menu",
  "deltas",
  "decisions",
  "links",
  "archive",
]);

interface SeatRequest {
  readonly seat?: Starter;
  /** The run that started the seat, when it is a program's own. */
  readonly heldBy?: string;
  readonly lifecycleOnly?: true;
  readonly command: { readonly id: string; readonly action: string };
}

/** What `inspect` adds for a run seats started or changed. */
interface SeatRecord {
  readonly startedBy?: Starter;
  readonly seatActions?: readonly SeatAction[];
}

class RunStarters {
  private readonly store: WorkflowStore;
  private readonly starters: Starters;
  private readonly batches: Batches;
  constructor(store: WorkflowStore) {
    this.store = store;
    this.starters = new Starters(store);
    this.batches = new Batches(store);
  }

  /** Whether `id` already names something under this root: a run, a batch, an endpoint or removed history. */
  private isTaken(id: string): boolean {
    const admitted = this.store.db
      .query<unknown, [string, string]>(
        "SELECT 1 FROM reaction_runs WHERE run=? UNION ALL SELECT 1 FROM endpoints WHERE run=? LIMIT 1",
      )
      .get(id, id);
    return (
      admitted !== null ||
      this.batches.read(id) !== undefined ||
      this.store.isRemoved(id) ||
      this.store.list().some((row) => row.id === id)
    );
  }

  /** The seat that started `id`, and what seats did to it since; nothing of either for a run only the host touched. */
  of(id: string): SeatRecord {
    const startedBy = this.starters.of(id);
    const seatActions = this.starters.actionsOf(id);
    return {
      ...(startedBy && { startedBy }),
      ...(seatActions.length > 0 && { seatActions }),
    };
  }

  /** The run that started `seat`, when the seat is a program's own terminal; undefined for any other seat. */
  holderOf(seat: string): string | undefined {
    const row = this.store.db
      .query<{ run: string }, [string, string]>(
        `SELECT run FROM endpoints e WHERE json_extract(e.record, '$.terminalSeat') = ?1
           OR EXISTS (SELECT 1 FROM json_each(e.record, '$.capLives') c WHERE json_extract(c.value, '$.seat') = ?2)
         LIMIT 1`,
      )
      .get(seat, seat);
    return row?.run;
  }

  isStarter(seat: Starter, id: unknown): boolean {
    return typeof id === "string" && this.starters.of(id)?.seat === seat.seat;
  }

  /** Why a program's own seat may not send `action` for `id`: whose seat it is, whose run that is, and what it may do. */
  refusal(
    seat: Starter,
    heldBy: string,
    target: { readonly id?: unknown; readonly action?: unknown },
  ): Error {
    const { id, action } = target;
    if (typeof id !== "string" || id.length === 0) {
      return new Error(
        `Seat ${seat.seat} was started by program run ${heldBy}, and ${String(action)} is not about a run it started. A program's own seat drives the runs it starts itself, lists runs, cancels one and starts a plain command; the host or a seat no program started sends this.`,
      );
    }
    const starter = this.starters.of(id);
    let who = "the host";
    if (starter !== undefined) {
      who = `seat ${starter.seat}`;
    }
    return new Error(
      `Seat ${seat.seat} was started by program run ${heldBy}, and run ${id} was started by ${who}. A program's own seat drives the runs it starts itself, lists runs, cancels one and starts a plain command; the host or a seat no program started drives ${id}.`,
    );
  }

  /** Records a request a seat sent that went through, unless it only read the run or named none. */
  acted(seat: Starter | undefined, target: { readonly id?: unknown; readonly action?: unknown }): void {
    const { id, action } = target;
    if (
      seat !== undefined &&
      typeof id === "string" &&
      id.length > 0 &&
      typeof action === "string" &&
      !READS.has(action)
    ) {
      this.starters.acted(id, action, seat, Date.now());
    }
  }

  /** A failed start releases its claim only if nothing was admitted under the ID. */
  async run<T>(request: SeatRequest, dispatch: () => Promise<T>): Promise<T> {
    const { command, seat, heldBy } = request;
    if (!(seat && startsRun(command.action))) {
      return await dispatch();
    }
    const isNamed = !this.isTaken(command.id) && this.starters.record(command.id, seat, Date.now());
    if (heldBy !== undefined && !request.lifecycleOnly && !this.isStarter(seat, command.id)) {
      throw this.refusal(seat, heldBy, command);
    }
    try {
      return await dispatch();
    } catch (error) {
      if (isNamed && !this.isTaken(command.id)) {
        this.starters.forget(command.id);
      }
      throw error;
    }
  }
}

export { RunStarters, startsRun };
