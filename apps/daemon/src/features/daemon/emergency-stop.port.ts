/**
 * The crash path's hold on the seats. Both calls return at once and never wait, because the process
 * exits right after them (`Main.kt:48-80,1236-1248`).
 */
export interface EmergencyStop {
  /** Stamps every live seat's episode. A seat already stamped keeps its first stamp. */
  stampLiveSeats(reason: "faultTruncated"): void;
  /** Stops every scope not yet confirmed stopped, live or exited. */
  killAllSeats(): void;
}
