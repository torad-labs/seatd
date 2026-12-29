/**
 * Which seats started and changed a run, and what a program's own seat may drive. A seat drives a program root as
 * the host does: seats run as the daemon's own user. So a run keeps the name and episode of the seat that started it
 * and of every seat that stopped, answered or changed it, and whoever inspects the run sees them.
 *
 * A program's own seat is the one exception: a terminal a run started, the plain command of `run -- argv` included.
 * It drives the runs it started itself, and otherwise lists runs, cancels one and starts a plain command, as it
 * always could. So an agent a run seated cannot answer that run's own decisions or supply its receipts by asking.
 * This is a convention between a program and its seats, not confinement: a child a program confined is refused at
 * the socket before any credential is read.
 */
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { type SeatAction, type Starter, Starters } from "../adapters/sqlite/starters.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";

/** The requests that start a run under the ID they name. */
const STARTS: ReadonlySet<string> = new Set(["run", "batch"]);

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
      ...(startedBy !== undefined && { startedBy: { seat: startedBy.seat, episode: startedBy.episode } }),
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

  /** Whether `seat` started `id`. */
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

  /**
   * Runs a request. A seat's start under an ID nothing holds yet names the seat as the run's starter; a start on a
   * run that is there is that run again and changes no starter. A program's own seat is refused a start on a run it
   * did not start, apart from the plain command start it could always repeat. A start that fails before anything
   * took the ID leaves no starter behind.
   */
  async run<T>(request: SeatRequest, dispatch: () => Promise<T>): Promise<T> {
    const { command, seat, heldBy } = request;
    const isNamed =
      seat !== undefined &&
      STARTS.has(command.action) &&
      !this.isTaken(command.id) &&
      this.starters.record(command.id, seat, Date.now());
    if (
      seat !== undefined &&
      heldBy !== undefined &&
      !request.lifecycleOnly &&
      STARTS.has(command.action) &&
      !this.isStarter(seat, command.id)
    ) {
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

/** Whether `action` starts a run, which the ID it names decides the starter of (`RunStarters.run`). */
function startsRun(action: unknown): boolean {
  return typeof action === "string" && STARTS.has(action);
}

export { RunStarters, startsRun };
