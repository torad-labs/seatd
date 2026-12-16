import { err, ok } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { storableLaunchEnv } from "#kernel/seatd-authority-env.ts";
import type { DeclarationRepository } from "./declaration.repository.ts";
import type { DeclarationRead, StoredDeclaration } from "./declaration.types.ts";

/**
 * A stored memory row copies its collections so callers cannot edit the durable value after a write, and holds its
 * environment as the port stores it, without seatd's authority.
 */
function storedRead(declaration: StoredDeclaration): DeclarationRead {
  return ok({
    ...declaration,
    extraArgs: [...declaration.extraArgs],
    env: storableLaunchEnv(declaration.env),
  });
}

export interface DeclarationRepositoryMemory extends DeclarationRepository {
  /**
   * Leaves the seat's row as a hand edit of the store can: present, and no longer readable as a
   * declaration. It reads back as a failed read for its own seat, stays in its place in the order,
   * and stays as it is until `put` or `remove` is called on purpose, as the port promises.
   */
  damage(seat: SeatName, reason: string): void;
  /**
   * Leaves the seat's row as a daemon from before the authority filter wrote it: its environment as given, seatd's
   * authority included, which a put no longer stores. It reads back as written until a write of the row replaces it.
   */
  putAsWritten(declaration: StoredDeclaration): void;
  /**
   * Notes the rows as they stand and returns the function that puts them back there, order included, so the memory
   * storage's transaction undoes a fold that did not land whole, as SQLite's does.
   */
  checkpoint(): () => void;
}

/** Declarations in memory, for tests and the memory storage branch. */
export function createDeclarationRepositoryMemory(): DeclarationRepositoryMemory {
  // A Map keeps its keys in insertion order, and setting an existing key keeps its place.
  const rows = new Map<SeatName, DeclarationRead>();

  return {
    checkpoint: (): (() => void) => {
      const saved = new Map(rows);
      return (): void => {
        rows.clear();
        for (const [seat, read] of saved) {
          rows.set(seat, read);
        }
      };
    },
    get: (seat: SeatName): DeclarationRead | undefined => rows.get(seat),
    list: (): readonly DeclarationRead[] => [...rows.values()],
    put: (declaration: StoredDeclaration): void => {
      rows.set(declaration.seat, storedRead(declaration));
    },
    insertIfAbsent: (declaration: StoredDeclaration): boolean => {
      if (rows.has(declaration.seat)) {
        return false;
      }
      rows.set(declaration.seat, storedRead(declaration));
      return true;
    },
    move: (from: SeatName, declaration: StoredDeclaration): boolean => {
      if (rows.has(declaration.seat)) {
        return false;
      }
      rows.set(declaration.seat, storedRead(declaration));
      rows.delete(from);
      return true;
    },
    putAsWritten: (declaration: StoredDeclaration): void => {
      let env: Readonly<Record<string, string>> | undefined;
      if (declaration.env !== undefined) {
        env = { ...declaration.env };
      }
      rows.set(declaration.seat, ok({ ...declaration, extraArgs: [...declaration.extraArgs], env }));
    },
    damage: (seat: SeatName, reason: string): void => {
      rows.set(seat, err({ seat, reason }));
    },
    remove: (seat: SeatName): boolean => rows.delete(seat),
    has: (seat: SeatName): boolean => rows.has(seat),
  };
}
