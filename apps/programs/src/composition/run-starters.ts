/**
 * Which seat started a run. A seat drives a program root as the host does: seats run as the daemon's own user, and a
 * child a program confined is refused at the socket before any credential is read. What a seat's start adds is its
 * name on the run, so whoever inspects the run sees who started it.
 */
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { type Starter, Starters } from "../adapters/sqlite/starters.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { programRoster } from "./prebind-inspection.ts";

/** The requests that start a run under the ID they name. */
const STARTS: ReadonlySet<string> = new Set(["run", "batch"]);

interface SeatRequest {
  readonly starter?: Starter;
  readonly command: { readonly id: string; readonly action: string };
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

  of(id: string): Starter | undefined {
    return this.starters.of(id);
  }

  /**
   * Runs a request. A seat's start under an ID nothing holds yet names the seat as the run's starter; a start on a
   * run that is there is that run again and changes no starter. A start that fails before anything took the ID
   * leaves no starter behind.
   */
  async run<T>({ command, starter }: SeatRequest, dispatch: () => Promise<T>): Promise<T> {
    const isNamed =
      starter !== undefined &&
      STARTS.has(command.action) &&
      !this.isTaken(command.id) &&
      this.starters.record(command.id, starter, Date.now());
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
