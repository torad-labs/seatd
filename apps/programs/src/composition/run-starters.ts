/**
 * Which seats started and changed a run. A seat drives a program root as the host does: seats run as the daemon's
 * own user, and a child a program confined is refused at the socket before any credential is read. So a run keeps
 * the name and episode of the seat that started it and of every seat that stopped, answered or changed it, and
 * whoever inspects the run sees them. It is a record only: it asks nothing and refuses nothing.
 */
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { type SeatAction, type Starter, Starters } from "../adapters/sqlite/starters.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { programRoster } from "./prebind-inspection.ts";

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
]);

interface SeatRequest {
  readonly seat?: Starter;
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
    return (
      programRoster(this.store, false).includes(id) ||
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
   * run that is there is that run again and changes no starter. A start that fails before anything took the ID
   * leaves no starter behind.
   */
  async run<T>({ command, seat }: SeatRequest, dispatch: () => Promise<T>): Promise<T> {
    const isNamed =
      seat !== undefined &&
      STARTS.has(command.action) &&
      !this.isTaken(command.id) &&
      this.starters.record(command.id, seat, Date.now());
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

export { RunStarters };
