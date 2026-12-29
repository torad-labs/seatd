import type { SeatName } from "#kernel/seat-name.ts";

/** What a seat's session was read to be called: `person` is the newest name a person gave it, if it has one. */
export interface SessionNameRead {
  readonly person: string | undefined;
}

/**
 * Each running seat's harness session, as the names that follow it see it (docs/architecture.md sections 2 to 4).
 * Composition reads it from the seat's bound session, its harness profile's `sessions.name`, and the files the
 * harness keeps its names in.
 */
export interface SeatSessionNames {
  /**
   * The running seats whose harness names its sessions, by the names their processes were launched under. Each call
   * begins one reading of them: within it a seat's session is looked up at most once, and while nothing about the
   * seat or its folder has changed, at most once a minute.
   */
  seats(): readonly SeatName[];
  /**
   * The newest name a person gave the seat's session, never one its harness made up nor one seatd gave it; undefined
   * while the seat's session cannot be told, which says nothing of its name.
   */
  personNameOf(seat: SeatName): SessionNameRead | undefined;
  /**
   * Gives the seat's session `name`, as `--name` or `/rename` would: a harness that names a session only by an entry
   * gets one written. False when its session is not known yet or the entry could not be written.
   */
  nameSession(seat: SeatName, name: SeatName): boolean;
  /**
   * Names the seat's session after the seat once, when its harness names a session only by an entry and seatd has
   * found the session (Codex, whose launch takes no name). Nothing for a session already named so.
   */
  nameNewSession(seat: SeatName): void;
  /**
   * The name the standard gives the seat for a session `session`, `<project>-<worktree>-<session>` where the seat
   * works, counted past every name another seat holds or answers to (docs/architecture.md section 1).
   */
  seatNameFor(seat: SeatName, session: string): Promise<SeatName | undefined>;
}
