import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { StoredDeclaration } from "./declaration.types.ts";
import { declaredEndpoint, providerFieldsKept } from "./declarations-endpoint.service.ts";
import type { DeclarationsFailure } from "./declarations-failure.service.ts";
import { type DeclarationsState, isSameDeclaration, putDeclared } from "./declarations-state.service.ts";
import {
  parseNewSeat,
  parseSeat,
  readDeclaration,
  validateExtraArgs,
  validateLaunchEnv,
  validateSessionId,
} from "./declarations-validation.service.ts";
import type { DeclareInput } from "./declarations-verbs.types.ts";
import type { DeclaredHarness } from "./harness-rules.port.ts";
import { mergeLaunchEnv } from "./launch-env.policy.ts";
import { workAfter } from "./work-label-change.policy.ts";

/** What a declare call names that checked out: the seat, and the harness its provider names. */
interface CheckedDeclare {
  readonly seat: SeatName;
  readonly harness: DeclaredHarness | undefined;
}

/** Every field the call supplies, checked before any state is read or changed. */
function checkDeclare(
  state: DeclarationsState,
  input: DeclareInput,
): Result<CheckedDeclare, DeclarationsFailure> {
  const seatResult = parseNewSeat(input.seat, state.nameMaxBytes);
  if (!seatResult.ok) {
    return seatResult;
  }
  const harness = state.harnesses.harnessOf(input.provider);
  if (input.provider.length === 0 || input.provider.includes("\u0000")) {
    return err({ kind: "malformed", reason: "provider must name a program" });
  }
  const workDirParsed = parseAbsolutePath(input.workDir);
  if (!workDirParsed.ok) {
    return err({ kind: "malformed", reason: "workDir must be an absolute path" });
  }
  const extraArgsCheck = validateExtraArgs(input.extraArgs);
  if (!extraArgsCheck.ok) {
    return extraArgsCheck;
  }
  const envCheck = validateLaunchEnv(input.env);
  if (!envCheck.ok) {
    return envCheck;
  }
  const sessionCheck = validateSessionId(input.harnessSessionId);
  if (!sessionCheck.ok) {
    return sessionCheck;
  }
  return ok({ seat: seatResult.value, harness });
}

/** The row a declare call stores: the call's fields over what the stored row of the same provider keeps. */
function declaredRow(
  input: DeclareInput,
  context: { readonly seat: SeatName; readonly endpoint: string | undefined; readonly now: number },
  existing: StoredDeclaration | undefined,
): StoredDeclaration {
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

export function declare(
  state: DeclarationsState,
  input: DeclareInput,
): Result<{ readonly seat: SeatName; readonly isUpdated: boolean }, DeclarationsFailure> {
  const checked = checkDeclare(state, input);
  if (!checked.ok) {
    return checked;
  }
  const { seat, harness } = checked.value;

  if (input.ifAbsent === true) {
    // This check and the repository insert below are synchronous, so no live or in-flight ad-hoc spawn is claimed.
    if (state.seats.isNameHeld(seat)) {
      return err({ kind: "declarationExists", seat });
    }
    const endpoint = declaredEndpoint({
      provider: input.provider,
      harness,
      endpointProviders: state.harnesses.endpointProviders,
      given: input.endpoint,
      existing: undefined,
    });
    if (!endpoint.ok) {
      return endpoint;
    }
    const declaration = declaredRow(
      input,
      { seat, endpoint: endpoint.value, now: state.clock.now() },
      undefined,
    );
    if (!state.repository.insertIfAbsent(declaration)) {
      return err({ kind: "declarationExists", seat });
    }
    state.declaredAnew.add(seat);
    state.recordedSessions.delete(seat);
    return ok({ seat, isUpdated: false });
  }

  const existingRead = readDeclaration(state.repository, seat);
  if (!existingRead.ok) {
    return existingRead;
  }
  const existing = existingRead.value;
  const endpoint = declaredEndpoint({
    provider: input.provider,
    harness,
    endpointProviders: state.harnesses.endpointProviders,
    given: input.endpoint,
    existing,
  });
  if (!endpoint.ok) {
    return endpoint;
  }
  const declaration = declaredRow(
    input,
    { seat, endpoint: endpoint.value, now: state.clock.now() },
    existing,
  );
  putDeclared(state, declaration);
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
  // exit's row stays only while the seat is declared, so a person can see how it ended (docs/agent-integration.md section 3.2).
  const isForgotten = !state.seats.isAlive(seat) && state.seats.forgetExited(seat);
  // UNKNOWN_SEAT is for a seat the daemon does not know (§3.4). A live seat spawned ad hoc, or an exited one, has no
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
