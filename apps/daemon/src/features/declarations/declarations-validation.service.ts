import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { newSeatNameRefusal, parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { DeclarationRepository } from "./declaration.repository.ts";
import type { StoredDeclaration } from "./declaration.types.ts";
import { corruptFailure, type DeclarationsFailure } from "./declarations-failure.service.ts";
import { isGivenSessionId, sessionIdRefusal } from "./session-id.policy.ts";

/** What a declare or a start names, as its call sent it; `sessionId` is the one session id the call may give. */
interface NamedLaunch {
  readonly seat: string;
  readonly provider?: string | undefined;
  readonly workDir?: string | undefined;
  readonly sessionId: string | undefined;
}

export function parseSeat(raw: string): Result<SeatName, DeclarationsFailure> {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    return err({ kind: "malformed", reason: `invalid seat name: ${raw}` });
  }
  return ok(parsed.value);
}

/**
 * A seat a verb may store or launch: canonical, and a name a new seat may have. Declare and start refuse
 * any other before a row is written, so no declaration is left that could never start, and resume and
 * restart refuse it as it was sent, since the store may read a lone surrogate back as another name.
 */
export function parseNewSeat(
  raw: string,
  nameMaxBytes: number | undefined,
): Result<SeatName, DeclarationsFailure> {
  const parsed = parseSeat(raw);
  if (!parsed.ok) {
    return parsed;
  }
  const refusal = newSeatNameRefusal(parsed.value, nameMaxBytes);
  if (refusal !== undefined) {
    return err({ kind: "nameRefused", refusal });
  }
  return parsed;
}

/** The seat a declare or a start names, once every field it supplies is checked: before any state is read or changed. */
export function checkNamedLaunch(
  named: NamedLaunch,
  nameMaxBytes: number | undefined,
): Result<SeatName, DeclarationsFailure> {
  const seat = parseNewSeat(named.seat, nameMaxBytes);
  if (!seat.ok) {
    return seat;
  }
  const { provider, workDir } = named;
  if (provider !== undefined && (provider.length === 0 || provider.includes("\u0000"))) {
    return err({ kind: "malformed", reason: "provider must name a program" });
  }
  if (workDir !== undefined && !parseAbsolutePath(workDir).ok) {
    return err({ kind: "malformed", reason: "workDir must be an absolute path" });
  }
  const sessionCheck = validateSessionId(named.sessionId);
  if (!sessionCheck.ok) {
    return sessionCheck;
  }
  return seat;
}

/** A session id names a file, so anything but a plain file name is refused before it is stored or spawned. */
export function validateSessionId(sessionId: string | undefined): Result<void, DeclarationsFailure> {
  const refusal = sessionIdRefusal(sessionId);
  if (refusal === undefined) {
    return ok(undefined);
  }
  return err({ kind: "malformed", reason: refusal });
}

/** The session id as a declaration may record it: a plain file name, or none. */
export function recordableSessionId(sessionId: string | undefined): string | undefined {
  if (isGivenSessionId(sessionId) && sessionIdRefusal(sessionId) === undefined) {
    return sessionId;
  }
  return undefined;
}

/** The stored declaration, absent when none, refused when the row is damaged. */
export function readDeclaration(
  repository: DeclarationRepository,
  seat: SeatName,
): Result<StoredDeclaration | undefined, DeclarationsFailure> {
  const read = repository.get(seat);
  if (read === undefined) {
    return ok(undefined);
  }
  if (read.ok) {
    return ok(read.value);
  }
  return err(corruptFailure(read.error));
}
