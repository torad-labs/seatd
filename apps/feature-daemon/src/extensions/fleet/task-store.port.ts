import type { FleetTask } from "@seatd/protocol/fleet";
import type { FleetIntervention } from "@seatd/protocol/fleet-fields";

export interface StoredTask {
  readonly task: FleetTask;
  /** Task-local current-work sequence; private to the ledger and the seat's own view. */
  readonly revision: number;
  readonly isArchived: boolean;
}

/** Only the latest attempt can be visible or hold a claim. Archived attempts remain addressable. */
export interface TaskStore {
  transaction<T>(run: () => T): T;
  list(): readonly FleetTask[];
  interventions(): readonly FleetIntervention[];
  recordIntervention(entry: FleetIntervention): void;
  get(id: string, attempt?: number): StoredTask | undefined;
  active(seatId: string): FleetTask | undefined;
  save(task: FleetTask, mode: "claimed" | "visible" | "archived", options: { revision: number }): void;
}
