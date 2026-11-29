import { err, ok, type Result } from "#kernel/result.ts";
import { newSeatNameRefusal, parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { DeclarationRepository } from "./declaration.repository.ts";
import type { StoredDeclaration } from "./declaration.types.ts";
import { corruptFailure, type DeclarationsFailure } from "./declarations-failure.service.ts";
import { isGivenSessionId, sessionIdRefusal } from "./session-id.policy.ts";

const EXTRA_ARGS_REFUSAL = "extraArgs must be an array of strings";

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

export function validateExtraArgs(
  extraArgs: readonly string[] | undefined,
): Result<void, DeclarationsFailure> {
  if (extraArgs === undefined) {
    return ok(undefined);
  }
  if (!Array.isArray(extraArgs)) {
    return err({ kind: "malformed", reason: EXTRA_ARGS_REFUSAL });
  }
  for (const arg of extraArgs) {
    if (typeof arg !== "string") {
      return err({ kind: "malformed", reason: EXTRA_ARGS_REFUSAL });
    }
  }
  return ok(undefined);
}

/** Environment values are data, validated before storing a launch for later recovery. */
export function validateLaunchEnv(
  env: Readonly<Record<string, string>> | undefined,
): Result<void, DeclarationsFailure> {
  if (env === undefined) {
    return ok(undefined);
  }
  if (
    typeof env !== "object" ||
    env === null ||
    Array.isArray(env) ||
    Object.values(env).some((value) => typeof value !== "string")
  ) {
    return err({ kind: "malformed", reason: "env must be an object of strings" });
  }
  return ok(undefined);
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
