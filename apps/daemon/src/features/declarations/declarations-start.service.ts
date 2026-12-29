import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  type DeclarationRead,
  DISCARDED_SESSION_ID_WARNING,
  type StoredDeclaration,
} from "./declaration.types.ts";
import { sendWake, startDeclared, waitUntilStartable } from "./declarations-admission.service.ts";
import { declaredRow } from "./declarations-declare.service.ts";
import { endpointStartRefusal, storedEndpointOf, takesEndpoint } from "./declarations-endpoint.service.ts";
import { admissionFailure, type DeclarationsFailure } from "./declarations-failure.service.ts";
import { freshLaunchFrom } from "./declarations-launch.service.ts";
import { type DeclarationsState, isDeclaredAsBefore, putDeclared } from "./declarations-state.service.ts";
import { checkNamedLaunch, readDeclaration } from "./declarations-validation.service.ts";
import type { StartInput } from "./declarations-verbs.types.ts";
import type { StartedSeat } from "./seat-control.port.ts";
import { isGivenSessionId } from "./session-id.policy.ts";
import { isWorkChanged } from "./work-label-change.policy.ts";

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
    isWorkChanged(input)
  );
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
  const { existing, provider, workDir } = basis.value;

  // A profile can describe an endpoint variable without requiring an endpoint or a prior declaration.
  const harness = state.harnesses.harnessOf(provider);
  // A start names no endpoint; only the same provider can retain an explicitly declared endpoint.
  let endpoint: string | undefined;
  if (harness !== undefined && takesEndpoint(harness)) {
    endpoint = storedEndpointOf(existing, provider);
  }

  const declaration = declaredRow(
    { ...input, provider, workDir },
    { seat, endpoint, existing, now: state.clock.now() },
  );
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
  launchWarnings: readonly string[],
  resumeSessionId: string | undefined,
): readonly string[] {
  if (isGivenSessionId(resumeSessionId)) {
    return [...launchWarnings, DISCARDED_SESSION_ID_WARNING];
  }
  return launchWarnings;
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
): Promise<Result<StartedSeat, DeclarationsFailure>> {
  const seatResult = checkNamedLaunch({ ...input, sessionId: input.resumeSessionId }, state.nameMaxBytes);
  if (!seatResult.ok) {
    return seatResult;
  }
  const seat = seatResult.value;

  // A live seat is refused before anything is stored, as a malformed field is above. Past these
  // checks the supplied fields are stored before the spawn, so a start the seat service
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

  // The seat starts from its row, as recover starts it, and is woken as what it then runs.
  const result = await startDeclared(state, seat, { launchFrom: freshLaunchFrom(state) });
  if (!result.ok) {
    return err(admissionFailure(result.error, { seat, name: "start" }));
  }
  const { outcome, declaration: launched } = result.value;
  const warnings = warningsOfStart(result.value.warnings, input.resumeSessionId);
  return ok({ ...outcome, isWakeSent: sendWake(state, { seat, provider: launched.provider }), warnings });
}
