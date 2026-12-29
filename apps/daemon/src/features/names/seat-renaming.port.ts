import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/**
 * Why a seat was not renamed (docs/architecture.md section 5): it is neither running nor declared, it is starting or
 * ending, its stored declaration is damaged, the new name is another seat's, or no seat may have it. A pipe seat is
 * renamed by a caller only, never after the session its caller keeps.
 */
export type SeatRenameFailure =
  | { readonly kind: "seatGone"; readonly seat: SeatName }
  | { readonly kind: "notRunning"; readonly seat: SeatName; readonly state: string }
  /** A pipe seat, asked to follow its session's name: that session is its caller's, which names the seat itself. */
  | { readonly kind: "pipeSeat"; readonly seat: SeatName }
  /** The declaration that would move to the new name cannot be read back; the reason says which seat's and why. */
  | { readonly kind: "malformed"; readonly reason: string }
  | { readonly kind: "nameTaken"; readonly name: SeatName }
  | { readonly kind: "nameRefused"; readonly reason: string };

/** A rename that took. */
export interface SeatRenameOutcome {
  /** The name the seat's process was launched under, its key for the process's life; the new one for a declared seat. */
  readonly seat: SeatName;
  readonly from: SeatName;
  readonly to: SeatName;
  /** Whether the seat's harness session was given the new name too. */
  readonly isSessionNamed: boolean;
}

/** Why a rename is asked: by a caller, or by a person who renamed the seat's harness session. */
export type RenameCause = "caller" | "session";

/**
 * Renames a seat, running or declared, and everything that follows its name: its declaration, the workspace panes
 * that show it, and, for a caller's rename, its harness session (docs/architecture.md sections 3 and 5). Composition
 * joins the features it reaches.
 */
export interface SeatRenaming {
  rename(
    seat: SeatName,
    change: { readonly to: SeatName; readonly cause: RenameCause },
  ): Promise<Result<SeatRenameOutcome, SeatRenameFailure>>;
}
