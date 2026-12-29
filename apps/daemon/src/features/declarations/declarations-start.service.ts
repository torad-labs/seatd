import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  type DeclarationRead,
  DISCARDED_SESSION_ID_WARNING,
  type StoredDeclaration,
} from "./declaration.types.ts";
import { sendWake, startDeclared, waitUntilStartable } from "./declarations-admission.service.ts";
import { endpointStartRefusal, providerFieldsKept, takesEndpoint } from "./declarations-endpoint.service.ts";
import { admissionFailure, type DeclarationsFailure } from "./declarations-failure.service.ts";
import { freshLaunchFrom } from "./declarations-launch.service.ts";
import { type DeclarationsState, isDeclaredAsBefore, putDeclared } from "./declarations-state.service.ts";
import {
  parseNewSeat,
  readDeclaration,
  validateExtraArgs,
  validateLaunchEnv,
  validateSessionId,
} from "./declarations-validation.service.ts";
import type { StartInput } from "./declarations-verbs.types.ts";
import { mergeLaunchEnv } from "./launch-env.policy.ts";
import type { SeatStartOutcome } from "./seat-control.port.ts";
import { isGivenSessionId } from "./session-id.policy.ts";
import { isWorkChanged, workAfter } from "./work-label-change.policy.ts";

/** What a start works from: the row as it was stored, and the provider and folder the start runs with. */
interface StartBasis {
  readonly seat: SeatName;
  readonly existing: StoredDeclaration | undefined;
  readonly provider: string;
  readonly workDir: string;
}

/** Whether the call supplies any field a declaration keeps, so the start stores it before the spawn. */
function suppliesDeclarationField(input: StartInput): boolean {
  return (
    input.provider !== undefined ||
    input.workDir !== undefined ||
    input.model !== undefined ||
    input.effort !== undefined ||
    input.extraArgs !== undefined ||
    input.env !== undefined ||
    input.group !== undefined ||
    isWorkChanged(input) ||
    input.harnessSessionId !== undefined
  );
}

/** Validates supplied fields before any state change. */
function checkStartFields(
  input: StartInput,
  nameMaxBytes: number | undefined,
): Result<SeatName, DeclarationsFailure> {
  const seatResult = parseNewSeat(input.seat, nameMaxBytes);
  if (!seatResult.ok) {
    return seatResult;
  }
  if (input.provider !== undefined && (input.provider.length === 0 || input.provider.includes("\u0000"))) {
    return err({ kind: "malformed", reason: "provider must name a program" });
  }
  if (input.workDir !== undefined) {
    const parsed = parseAbsolutePath(input.workDir);
    if (!parsed.ok) {
      return err({ kind: "malformed", reason: "workDir must be an absolute path" });
    }
  }
  const extraArgsCheck = validateExtraArgs(input.extraArgs);
  if (!extraArgsCheck.ok) {
    return extraArgsCheck;
  }
  const envCheck = validateLaunchEnv(input.env);
  if (!envCheck.ok) {
    return envCheck;
  }
  const sessionCheck = validateSessionId(input.resumeSessionId);
  if (!sessionCheck.ok) {
    return sessionCheck;
  }
  const harnessCheck = validateSessionId(input.harnessSessionId);
  if (!harnessCheck.ok) {
    return harnessCheck;
  }
  return seatResult;
}

/** The stored row and the provider and folder the start runs with; refused when the start names neither. */
function startBasis(
  state: DeclarationsState,
  seat: SeatName,
  input: StartInput,
): Result<StartBasis, DeclarationsFailure> {
  const existingRead = readDeclaration(state.repository, seat);
  if (!existingRead.ok) {
    return existingRead;
  }
  const existing = existingRead.value;
  const provider = input.provider ?? existing?.provider;
  const workDir = input.workDir ?? existing?.workDir;
  if (provider === undefined || workDir === undefined) {
    return err({ kind: "malformed", reason: "not declared and no --provider/--work-dir" });
  }
  return ok({ seat, existing, provider, workDir });
}

/** The row a start stores: the call's fields over what the stored row of the same provider keeps. */
function startedRow(
  input: StartInput,
  basis: StartBasis,
  context: { readonly isEndpointTaken: boolean; readonly now: number },
): StoredDeclaration {
  const { existing, provider } = basis;
  const kept = providerFieldsKept(existing, provider);
  // A start names no endpoint; only the same provider can retain an explicitly declared endpoint.
  let endpoint: string | undefined;
  if (context.isEndpointTaken && existing?.provider === provider) {
    endpoint = existing?.endpoint;
  }
  return {
    seat: basis.seat,
    provider,
    workDir: basis.workDir,
    model: input.model ?? kept.model,
    effort: input.effort ?? existing?.effort ?? "high",
    extraArgs: input.extraArgs ?? kept.extraArgs,
    env: mergeLaunchEnv(existing?.env, input.env),
    group: input.group ?? existing?.group,
    work: workAfter(input, existing?.work),
    harnessSessionId: input.harnessSessionId ?? kept.harnessSessionId,
    endpoint,
    declaredAt: existing?.declaredAt ?? context.now,
    updatedAt: context.now,
  };
}

/** The row a start launches from, refused while the row cannot start. */
function prepareStart(
  state: DeclarationsState,
  seat: SeatName,
  input: StartInput,
): Result<StoredDeclaration, DeclarationsFailure> {
  const basis = startBasis(state, seat, input);
  if (!basis.ok) {
    return basis;
  }
  const { provider } = basis.value;

  // A profile can describe an endpoint variable without requiring an endpoint or a prior declaration.
  const harness = state.harnesses.harnessOf(provider);
  const isEndpointTaken = harness !== undefined && takesEndpoint(harness);

  const declaration = startedRow(input, basis.value, { isEndpointTaken, now: state.clock.now() });
  const refusal = endpointStartRefusal(declaration, harness);
  if (refusal !== undefined) {
    return err({ kind: "providerUntrusted", detail: refusal });
  }
  return ok(declaration);
}

/**
 * A fresh start never resumes, for any provider: a session id given to it is dropped, and the answer
 * says so rather than leaving the caller to think that conversation was picked up. A session the store
 * refused to record onto the declaration is said too.
 */
function warningsOfStart(
  launched: { readonly outcome: SeatStartOutcome; readonly warnings: readonly string[] },
  resumeSessionId: string | undefined,
): readonly string[] {
  const warnings = [...launched.outcome.warnings, ...launched.warnings];
  if (isGivenSessionId(resumeSessionId)) {
    return [...warnings, DISCARDED_SESSION_ID_WARNING];
  }
  return warnings;
}

/** Whether the seat's row still declares what it did at the earlier read. */
function isSameRow(
  state: DeclarationsState,
  earlier: DeclarationRead | undefined,
  now: DeclarationRead | undefined,
): boolean {
  if (earlier?.ok === true && now?.ok === true) {
    return isDeclaredAsBefore(state, { before: earlier.value, now: now.value });
  }
  return earlier === undefined && now === undefined;
}

export async function start(
  state: DeclarationsState,
  input: StartInput,
): Promise<Result<SeatStartOutcome, DeclarationsFailure>> {
  const seatResult = checkStartFields(input, state.nameMaxBytes);
  if (!seatResult.ok) {
    return seatResult;
  }
  const seat = seatResult.value;

  // A live seat is refused before anything is stored, as a malformed field is above. Past these
  // checks the supplied fields are stored before the spawn (§2.3), so a start the seat service
  // refuses, at capacity for instance, still leaves them for the next start.
  const asked = state.repository.get(seat);
  const startable = await waitUntilStartable(state, seat, { connectionLost: input.connectionLost });
  if (!startable.ok) {
    return startable;
  }
  const found = state.repository.get(seat);
  if (asked !== undefined && found === undefined) {
    return err(admissionFailure({ kind: "undeclared" }, { seat, name: "start" }));
  }
  const prepared = prepareStart(state, seat, input);
  if (!prepared.ok) {
    return prepared;
  }

  // A row declared while this start waited is newer than the fields it was asked with.
  if (suppliesDeclarationField(input) && isSameRow(state, asked, found)) {
    putDeclared(state, prepared.value);
  }

  // The seat starts from its row, as recover starts it, and is woken as what it then runs (§2.3, §3.3).
  const result = await startDeclared(state, seat, { launchFrom: freshLaunchFrom(state) });
  if (!result.ok) {
    return err(admissionFailure(result.error, { seat, name: "start" }));
  }
  const { outcome, declaration: launched } = result.value;
  const warnings = warningsOfStart(result.value, input.resumeSessionId);
  return ok({ ...outcome, isWakeSent: sendWake(state, { seat, provider: launched.provider }), warnings });
}
