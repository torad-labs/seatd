import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { StoredDeclaration } from "./declaration.types.ts";
import { declaredEndpoint, providerFieldsKept } from "./declarations-endpoint.service.ts";
import type { DeclarationsFailure } from "./declarations-failure.service.ts";
import { type DeclarationsState, isSameDeclaration, putDeclared } from "./declarations-state.service.ts";
import { checkNamedLaunch, parseSeat, readDeclaration } from "./declarations-validation.service.ts";
import type { DeclareInput } from "./declarations-verbs.types.ts";
import { mergeLaunchEnv } from "./launch-env.policy.ts";
import { workAfter } from "./work-label-change.policy.ts";

/**
 * Whether a declare made a row that no longer describes the process running from the one before: a new row, or any
 * field changed but the session. A row declared again with only another session still describes it, so the session
 * that process runs, which is what ran, wins over the one declared.
 */
function isDeclaredAnew(existing: StoredDeclaration | undefined, declared: StoredDeclaration): boolean {
  return (
    existing === undefined ||
    !isSameDeclaration(
      { ...existing, harnessSessionId: undefined },
      { ...declared, harnessSessionId: undefined },
    )
  );
}

/** The row a declare or a start stores: the call's fields over what the stored row of the same provider keeps. */
export function declaredRow(
  input: DeclareInput,
  context: {
    readonly seat: SeatName;
    readonly endpoint: string | undefined;
    readonly existing: StoredDeclaration | undefined;
    readonly now: number;
  },
): StoredDeclaration {
  const { existing } = context;
  const kept = providerFieldsKept(existing, input.provider);
  return {
    seat: context.seat,
    provider: input.provider,
    workDir: input.workDir,
    model: input.model ?? kept.model,
    effort: input.effort ?? existing?.effort ?? "high",
    extraArgs: input.extraArgs ?? kept.extraArgs,
    env: mergeLaunchEnv(existing?.env, input.env),
    group: input.group ?? existing?.group,
    work: workAfter(input, existing?.work),
    harnessSessionId: input.harnessSessionId ?? kept.harnessSessionId,
    endpoint: context.endpoint,
    declaredAt: existing?.declaredAt ?? context.now,
    updatedAt: context.now,
  };
}

export function declare(
  state: DeclarationsState,
  input: DeclareInput,
): Result<{ readonly seat: SeatName; readonly isUpdated: boolean }, DeclarationsFailure> {
  const checked = checkNamedLaunch({ ...input, sessionId: input.harnessSessionId }, state.nameMaxBytes);
  if (!checked.ok) {
    return checked;
  }
  const seat = checked.value;

  let existing: StoredDeclaration | undefined;
  if (input.ifAbsent === true) {
    // This check and the repository insert below are synchronous, so no live or in-flight ad-hoc spawn is claimed.
    if (state.seats.isNameHeld(seat)) {
      return err({ kind: "declarationExists", seat });
    }
  } else {
    const read = readDeclaration(state.repository, seat);
    if (!read.ok) {
      return read;
    }
    existing = read.value;
  }

  const endpoint = declaredEndpoint({
    provider: input.provider,
    harness: state.harnesses.harnessOf(input.provider),
    endpointProviders: state.harnesses.endpointProviders,
    given: input.endpoint,
    existing,
  });
  if (!endpoint.ok) {
    return endpoint;
  }
  const declaration = declaredRow(input, {
    seat,
    endpoint: endpoint.value,
    existing,
    now: state.clock.now(),
  });
  if (input.ifAbsent !== true) {
    putDeclared(state, declaration);
  } else if (state.repository.insertIfAbsent(declaration)) {
    state.recordedSessions.delete(seat);
  } else {
    return err({ kind: "declarationExists", seat });
  }
  if (isDeclaredAnew(existing, declaration)) {
    state.declaredAnew.add(seat);
  }
  return ok({ seat, isUpdated: existing !== undefined });
}

export function undeclare(
  state: DeclarationsState,
  seatRaw: string,
): Result<{ readonly seat: SeatName; readonly isRemoved: boolean }, DeclarationsFailure> {
  const seatResult = parseSeat(seatRaw);
  if (!seatResult.ok) {
    return seatResult;
  }
  const seat = seatResult.value;
  const isRemoved = state.repository.remove(seat);
  // A seat whose process has exited leaves `list` with its declaration: the owner says the seat is gone. A natural
  // exit's row stays only while the seat is declared, so a person can see how it ended (docs/agent-integration.md).
  const isForgotten = !state.seats.isAlive(seat) && state.seats.forgetExited(seat);
  // UNKNOWN_SEAT is for a seat the daemon does not know. A live seat spawned ad hoc, or an exited one, has no
  // declaration to remove, yet it is known, so the answer is that nothing was removed.
  if (!(isRemoved || isForgotten || state.seats.isAlive(seat))) {
    return err({ kind: "unknownSeat", seat });
  }
  return ok({ seat, isRemoved });
}

export function getDeclaration(
  state: DeclarationsState,
  seatRaw: string,
): Result<StoredDeclaration, DeclarationsFailure> {
  const seatResult = parseSeat(seatRaw);
  if (!seatResult.ok) {
    return seatResult;
  }
  const seat = seatResult.value;
  const declaration = readDeclaration(state.repository, seat);
  if (!declaration.ok) {
    return declaration;
  }
  if (declaration.value === undefined) {
    return err({ kind: "unknownSeat", seat });
  }
  return ok(declaration.value);
}
