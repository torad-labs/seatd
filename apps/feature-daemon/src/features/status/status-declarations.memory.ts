import type { SeatName } from "#kernel/seat-name.ts";
import type { StatusDeclarationRead, StoredDeclaration } from "./status.types.ts";
import type { StatusDeclarationsPort } from "./status-declarations.port.ts";

export interface StatusDeclarationsMemory extends StatusDeclarationsPort {
  set(declaration: StoredDeclaration): void;
  /** The seat's row is stored, but its cells no longer read back as a declaration. */
  damage(seat: SeatName): void;
  remove(seat: SeatName): void;
}

export function createStatusDeclarationsMemory(): StatusDeclarationsMemory {
  const entries = new Map<SeatName, StatusDeclarationRead>();
  return {
    read: (seat: SeatName): StatusDeclarationRead => entries.get(seat) ?? { kind: "none" },
    set: (declaration: StoredDeclaration): void => {
      entries.set(declaration.seat, { kind: "declared", declaration });
    },
    damage: (seat: SeatName): void => {
      entries.set(seat, { kind: "damaged" });
    },
    remove: (seat: SeatName): void => {
      entries.delete(seat);
    },
  };
}
