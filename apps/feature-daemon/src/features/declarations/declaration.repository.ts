import type { SeatName } from "#kernel/seat-name.ts";
import type { DeclarationMark, DeclarationRead, StoredDeclaration } from "./declaration.types.ts";

/**
 * Durable seat declarations, one row per seat (§2.1). Synchronous like every repository.
 *
 * A row that no longer reads back as a declaration is reported as a failed read for its own seat,
 * never repaired and never replaced by defaults: the stored cell stays as the operator left it
 * until `put` or `remove` is called on purpose.
 */
export interface DeclarationRepository {
  get(seat: SeatName): DeclarationRead | undefined;
  /** Every row in insertion order, a damaged one as a failed read so the rest stay reachable. */
  list(): readonly DeclarationRead[];
  /**
   * Every row's mark, a damaged row's too, in an order that stays the same while no row changes: nothing else of a row
   * is read, so nothing else of it is judged. It costs a small part of what `list` does, whose rows carry their
   * environments.
   */
  marks(): readonly DeclarationMark[];
  /**
   * Inserts or replaces the row for the seat. Its environment is stored without seatd's authority
   * (`storableLaunchEnv`), whatever the writer copied into it, so no write path keeps a caller's tokens.
   */
  put(declaration: StoredDeclaration): void;
  /** Inserts only when no row, healthy or damaged, already names the seat, its environment stored as `put` stores it. */
  insertIfAbsent(declaration: StoredDeclaration): boolean;
  /**
   * Stores `declaration` under its seat, as `insertIfAbsent` does, and deletes the row of `from`, in one write: both
   * land or neither does, so no failure leaves the seat declared under both names or under neither. When a row,
   * healthy or damaged, already names `declaration.seat`, nothing changes and the answer is false.
   */
  move(from: SeatName, declaration: StoredDeclaration): boolean;
  /** Deletes the row, damaged or not. Returns true when a row was present. */
  remove(seat: SeatName): boolean;
  has(seat: SeatName): boolean;
}
