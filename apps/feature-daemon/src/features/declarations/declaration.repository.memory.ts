import { err, ok } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { storableLaunchEnv } from "#kernel/seatd-authority-env.ts";
import type { DeclarationRepository } from "./declaration.repository.ts";
import type { DeclarationMark, DeclarationRead, StoredDeclaration } from "./declaration.types.ts";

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

/** A row as it is held: what it reads back as, and its mark, which damage to the rest of the row leaves standing. */
interface MemoryRow {
  readonly read: DeclarationRead;
  readonly mark: DeclarationMark;
}

function rowOf(declaration: StoredDeclaration, read: DeclarationRead = storedRead(declaration)): MemoryRow {
  const { seat, workDir, updatedAt } = declaration;
  return { read, mark: { seat, workDir, updatedAt } };
}

export interface DeclarationRepositoryMemory extends DeclarationRepository {
  /**
   * Leaves the seat's row as a hand edit of the store can: present, and no longer readable as a
   * declaration. It reads back as a failed read for its own seat, stays in its place in the order,
   * and stays as it is until `put` or `remove` is called on purpose, as the port promises. Its mark stays as it was;
   * a seat with no row gets one declared at the root folder, since every stored row names a folder.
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
  const rows = new Map<SeatName, MemoryRow>();

  return {
    checkpoint: (): (() => void) => {
      const saved = new Map(rows);
      return (): void => {
        rows.clear();
        for (const [seat, row] of saved) {
          rows.set(seat, row);
        }
      };
    },
    get: (seat: SeatName): DeclarationRead | undefined => rows.get(seat)?.read,
    list: (): readonly DeclarationRead[] => [...rows.values()].map(({ read }) => read),
    marks: (): readonly DeclarationMark[] => [...rows.values()].map(({ mark }) => mark),
    put: (declaration: StoredDeclaration): void => {
      rows.set(declaration.seat, rowOf(declaration));
    },
    insertIfAbsent: (declaration: StoredDeclaration): boolean => {
      if (rows.has(declaration.seat)) {
        return false;
      }
      rows.set(declaration.seat, rowOf(declaration));
      return true;
    },
    move: (from: SeatName, declaration: StoredDeclaration): boolean => {
      if (rows.has(declaration.seat)) {
        return false;
      }
      rows.set(declaration.seat, rowOf(declaration));
      rows.delete(from);
      return true;
    },
    putAsWritten: (declaration: StoredDeclaration): void => {
      let env: Readonly<Record<string, string>> | undefined;
      if (declaration.env !== undefined) {
        env = { ...declaration.env };
      }
      const read = ok({ ...declaration, extraArgs: [...declaration.extraArgs], env });
      rows.set(declaration.seat, rowOf(declaration, read));
    },
    damage: (seat: SeatName, reason: string): void => {
      const mark = rows.get(seat)?.mark ?? { seat, workDir: "/", updatedAt: 0 };
      rows.set(seat, { read: err({ seat, reason }), mark });
    },
    remove: (seat: SeatName): boolean => rows.delete(seat),
    has: (seat: SeatName): boolean => rows.has(seat),
  };
}
