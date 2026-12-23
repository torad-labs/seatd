import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { DeclarationRepository } from "./declaration.repository.ts";
import type { DeclarationRead, StoredDeclaration } from "./declaration.types.ts";

/* What the declaration repository's contract suites build their rows from. */

type CreateRepository = () => DeclarationRepository;

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in contract: ${raw}`);
  }
  return parsed.value;
}

/** The declaration of a row the contract expects to read back whole. */
function whole(read: DeclarationRead | undefined): StoredDeclaration | undefined {
  if (read === undefined) {
    return undefined;
  }
  if (!read.ok) {
    throw new Error(`contract row for ${read.error.seat} is corrupt: ${read.error.reason}`);
  }
  return read.value;
}

function declarationFor(
  seatRaw: string,
  overrides: Partial<Omit<StoredDeclaration, "seat">> = {},
): StoredDeclaration {
  const seat = seatNamed(seatRaw);
  return {
    seat,
    provider: "claude",
    workDir: "/home/m/x",
    model: undefined,
    effort: "high",
    extraArgs: [],
    harnessSessionId: undefined,
    endpoint: undefined,
    declaredAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

export type { CreateRepository };
export { declarationFor, seatNamed, whole };
