import type { SeatName } from "#kernel/seat-name.ts";
import type { TaskOutcome } from "#kernel/task-outcome.ts";

export interface FleetSignalsSink {
  onFleetOutcome(seat: SeatName, outcome: TaskOutcome): void;
}
