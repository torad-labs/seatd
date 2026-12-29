import { createMemoryLogger, type MemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { roleNamed, seatNamed } from "#kernel/_seat-names.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { IdSource, TokenBytes } from "#kernel/id-source.port.ts";
import { createJournalRepositoryMemory } from "#kernel/journal.repository.memory.ts";
import type {
  JournalEntry,
  JournalRepository,
  JournalSeq,
  StoredJournalEntry,
} from "#kernel/journal.repository.ts";
import type { ClientPrincipal } from "#kernel/principal.ts";
import type { Result } from "#kernel/result.ts";
import {
  type AccessService,
  type AttachMintCommand,
  type AttachTokenLimits,
  createAccessService,
  DEFAULT_ATTACH_TOKEN_LIMITS,
} from "./access.service.ts";
import type { MintedToken } from "./attach-token.types.ts";
import {
  type ClientTokenRepositoryMemory,
  createClientTokenRepositoryMemory,
} from "./client-token.repository.memory.ts";
import { createTokenRepositoryMemory } from "./token.repository.memory.ts";

/** The length the seeded draws of a seat, host or attach token pad to: 32 bytes, 64 hex characters. */
const SEAT_TOKEN_BYTES = 32;

/** The width of the counter at the end of a seeded uuid. */
const UUID_TAIL_WIDTH = 12;

const HEX_CHARS_PER_BYTE = 2;

// ── the doubles the service's ports need ──────────────────────────────────────
// Each is a real implementation with its technology replaced by a variable.

/** Each draw is the next number, zero-padded to the hex length asked for: distinct and predictable. */
function createSeededIdSource(): SeededIdSource {
  let drawn = 0;
  const tokens: string[] = [];

  function uuid(): string {
    return `00000000-0000-4000-8000-${String(drawn).padStart(UUID_TAIL_WIDTH, "0")}`;
  }

  function token(bytes: TokenBytes): string {
    drawn += 1;
    const hex = String(drawn).padStart(bytes * HEX_CHARS_PER_BYTE, "0");
    if (bytes === SEAT_TOKEN_BYTES) {
      tokens.push(hex);
    }
    return hex;
  }

  function tokensDrawn(): readonly string[] {
    return tokens;
  }

  return { uuid, token, tokensDrawn };
}

function createSteppableClock(startMs: number): SteppableClock {
  const manual = createManualClock(startMs);
  let wallOffsetMs = 0;

  function now(): number {
    return manual.now() + wallOffsetMs;
  }

  function stepWall(ms: number): void {
    wallOffsetMs += ms;
  }

  return { ...manual, now, stepWall };
}

function createFailingJournal(now: () => number): FailingJournal {
  const real = createJournalRepositoryMemory({ now });
  let isFailing = false;

  function append(entry: JournalEntry): JournalSeq {
    if (isFailing) {
      throw new Error("SQLITE_BUSY: database is locked");
    }
    return real.append(entry);
  }

  function since(seq: JournalSeq, limit: number): readonly StoredJournalEntry[] {
    return real.since(seq, limit);
  }

  function failAppends(): void {
    isFailing = true;
  }

  function recover(): void {
    isFailing = false;
  }

  return {
    append,
    since,
    prune: real.prune,
    all: real.all,
    failAppends,
    recover,
  };
}

/** A token of 64 hex characters, as a 32-byte draw is. */
export const TOKEN_LENGTH: number = SEAT_TOKEN_BYTES * HEX_CHARS_PER_BYTE;

/** A step of the wall clock that no lease's lifetime or issuance window could be confused with. */
export const ONE_HOUR_MS = 3_600_000;

/** A few seconds into a lease's lifetime. */
export const FEW_SECONDS_MS = 5000;

export const startedAt = 1_000_000;

export const defaultLimits: AttachTokenLimits = DEFAULT_ATTACH_TOKEN_LIMITS;

export interface SeededIdSource extends IdSource {
  /** Every 32-byte token drawn so far, in order: the seat, host and attach tokens. */
  tokensDrawn(): readonly string[];
}

/**
 * The manual clock with a wall clock that can be stepped on its own, as an operator or a time sync
 * does. Monotonic time is the manual clock's, so it moves only when a test advances it.
 */
export interface SteppableClock extends Clock {
  advance(ms: number): void;
  /** Moves wall time alone, forward or back. */
  stepWall(ms: number): void;
}

/** The journal when its disk fails: every append throws until `recover`. Reads are the real journal's. */
export interface FailingJournal extends JournalRepository {
  all(): readonly StoredJournalEntry[];
  failAppends(): void;
  recover(): void;
}

export interface Fixture {
  readonly access: AccessService;
  readonly clock: SteppableClock;
  readonly clientTokens: ClientTokenRepositoryMemory;
  readonly ids: SeededIdSource;
  readonly journal: FailingJournal;
  readonly logger: MemoryLogger;
}

export function roleOf(raw: string): ClientPrincipal {
  return { kind: "role", role: roleNamed(raw) };
}

export const seat = seatNamed("builder-a");
export const otherSeat = seatNamed("builder-b");
export const host: ClientPrincipal = { kind: "host" };
export const gym = roleOf("gym");

export function createFixture(
  limits: AttachTokenLimits = defaultLimits,
  roles: readonly string[] = [],
): Fixture {
  const clock = createSteppableClock(startedAt);
  const journal = createFailingJournal(() => clock.now());
  const clientTokens = createClientTokenRepositoryMemory();
  const ids = createSeededIdSource();
  const logger = createMemoryLogger();
  const access = createAccessService({
    tokens: createTokenRepositoryMemory(),
    clientTokens,
    roles: roles.map(roleNamed),
    journal,
    ids,
    clock,
    limits,
    logger,
  });
  return { access, clock, clientTokens, ids, journal, logger };
}

export function expectOk<T, E>(result: Result<T, E>): T {
  if (!result.ok) {
    throw new Error(`expected a success, got ${JSON.stringify(result.error)}`);
  }
  return result.value;
}

export function expectErr<T, E>(result: Result<T, E>): E {
  if (result.ok) {
    throw new Error(`expected a failure, got ${JSON.stringify(result.value)}`);
  }
  return result.error;
}

export const mintCommand = (fields: Partial<AttachMintCommand> = {}): AttachMintCommand => ({
  requester: host,
  seat,
  isSeatLive: true,
  isQuiesced: false,
  ...fields,
});

/** A mint followed by its one connection: the loop the issuance-rate caps exist to bound (`Auth.kt:37-44`). */
export function mintAndPresent(access: AccessService, command: AttachMintCommand): MintedToken {
  const minted = expectOk(access.mintAttachToken(command));
  expectOk(access.authenticate(minted.token));
  return minted;
}
