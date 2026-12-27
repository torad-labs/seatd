import type { SeatName } from "#kernel/seat-name.ts";

/** Explicit operator choice, tied to the kernel process and persisted episode that was inspected. */
export interface SessionBinding {
  readonly seat: SeatName;
  readonly owner: string;
  readonly sessionId: string;
  readonly path: string;
  readonly device: string;
  readonly inode: string;
  readonly template: string;
  readonly previousSessionId: string | undefined;
}

export interface SessionBindingRepository {
  get(seat: SeatName): SessionBinding | undefined;
  put(binding: SessionBinding): void;
  remove(seat: SeatName): void;
  transaction(change: () => void): void;
}
