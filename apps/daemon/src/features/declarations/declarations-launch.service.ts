import { withOptions } from "#kernel/option-args.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { StoredDeclaration } from "./declaration.types.ts";
import { endpointStartRefusal, endpointToSpawn } from "./declarations-endpoint.service.ts";
import type { DeclarationsFailure } from "./declarations-failure.service.ts";
import {
  type DeclarationsState,
  isDeclaredAsBefore,
  type Launch,
  type LaunchFrom,
} from "./declarations-state.service.ts";
import { recordableSessionId, validateSessionId } from "./declarations-validation.service.ts";
import type { DeclaredHarness } from "./harness-rules.port.ts";
import { isGivenSessionId } from "./session-id.policy.ts";

/** What a resume or restart spawns with: the session it resumes, the argv, and the warnings to surface. */
interface ResumePlan {
  readonly sessionId: string | undefined;
  readonly extraArgs: readonly string[];
  readonly warnings: readonly string[];
}

/** What a resume or restart is planned against: the session the call named, and the declared harness. */
interface ResumeOptions {
  readonly requestedSessionId: string | undefined;
  readonly harness: DeclaredHarness | undefined;
}

/** The session id a call gives wins over the stored one, and the stored one over the id the declared args name. */
function chosenSession(
  declaration: StoredDeclaration,
  options: ResumeOptions,
): Result<string | undefined, DeclarationsFailure> {
  if (isGivenSessionId(options.requestedSessionId)) {
    return ok(options.requestedSessionId);
  }
  return storedOrDeclaredSession(declaration, options.harness);
}

/** The session id as a plan carries it: a given one, or none. */
function givenSession(sessionId: string | undefined): string | undefined {
  if (isGivenSessionId(sessionId)) {
    return sessionId;
  }
  return undefined;
}

/**
 * The resume argv for a declared seat (§3.3), worked out before anything is killed or started so a
 * refusal leaves the seat as it was. The declared extra args stay, with the resume argv after their
 * options and before a `--`, but for the ones that choose a session: a harness that takes one session
 * choice refuses two, so its profile leaves them out and the resume argv names the only one. The stored
 * declaration keeps them. A session
 * id given on the call wins over the stored one, and the stored one over the id the declared args
 * name; a blank one counts as none given. A seat whose harness pins no session resumes the one its
 * declaration names, which the daemon records once it finds the seat's own session on disk; with none
 * recorded its harness may refuse it. A stored or declared id that is not a plain file name, which
 * only a row written before declare checked it can hold, is refused as a given one is, and so is the
 * empty id a declared session flag can name. A provider whose harness never resumes is refused.
 */
function planResume(
  declaration: StoredDeclaration,
  options: ResumeOptions,
): Result<ResumePlan, DeclarationsFailure> {
  const chosen = chosenSession(declaration, options);
  if (!chosen.ok) {
    return chosen;
  }
  const sessionId = chosen.value;
  const sessionCheck = validateSessionId(sessionId);
  if (!sessionCheck.ok) {
    return sessionCheck;
  }
  const { harness } = options;
  const resume = harness?.sessions.resume;
  if (harness === undefined || resume === undefined) {
    if (sessionId !== undefined) {
      return err({ kind: "resumeRefused", reason: "this program has no session resume configuration" });
    }
    return ok({ sessionId: undefined, extraArgs: declaration.extraArgs, warnings: [] });
  }
  const built = resume(sessionId);
  if (!built.ok) {
    return err({ kind: "resumeRefused", reason: built.error });
  }
  return ok({
    sessionId: givenSession(sessionId),
    extraArgs: withOptions(harness.sessions.argsKeptOnResume(declaration.extraArgs), built.value),
    warnings: [],
  });
}

/**
 * A fresh spawn of a stored declaration, as start and recover make it: never a resume, with the seat
 * pinned to a new session when its harness pins one. Once the spawn succeeds the seat runs a new
 * conversation, so the stored session is replaced by the one it runs: the pin, the id its declared
 * args name, or none, as for a harness whose session is found on disk later (§3.3). A row whose
 * harness takes an endpoint but declares a non-loopback one, which only a hand edit can leave, is refused,
 * so a damaged cell never reaches the harness. A provider with no profile starts a plain terminal.
 */
function freshLaunch(
  state: DeclarationsState,
  declaration: StoredDeclaration,
): Result<Launch, DeclarationsFailure> {
  const harness = state.harnesses.harnessOf(declaration.provider);
  const refusal = endpointStartRefusal(declaration, harness);
  if (refusal !== undefined) {
    return err({ kind: "providerUntrusted", detail: refusal });
  }
  const fresh = harness?.sessions.freshStart(declaration.extraArgs, () => state.ids.uuid()) ?? {
    extraArgs: declaration.extraArgs,
    runningSessionId: undefined,
  };
  return ok({
    declaration,
    request: {
      seat: declaration.seat,
      provider: declaration.provider,
      workDir: declaration.workDir,
      model: declaration.model,
      effort: declaration.effort,
      extraArgs: fresh.extraArgs,
      env: declaration.env,
      group: declaration.group,
      work: declaration.work,
      resumeSessionId: undefined,
      pinnedSessionId: fresh.runningSessionId,
      endpoint: endpointToSpawn(declaration, harness),
      mode: "fresh",
    },
    sessionId: recordableSessionId(fresh.runningSessionId),
    warnings: [],
  });
}

/**
 * The session a resume continues when the call names none: the stored one, else the id the declared
 * args name. A seat declared with a session flag that the daemon never started has no stored id, and
 * continuing in its place would pick the newest conversation in the working folder, which in a shared
 * checkout can be another seat's. For the same reason a declared session flag with an empty value, as
 * `--session-id=`, is refused rather than read as naming none.
 */
export function storedOrDeclaredSession(
  declaration: StoredDeclaration,
  harness: DeclaredHarness | undefined,
): Result<string | undefined, DeclarationsFailure> {
  if (isGivenSessionId(declaration.harnessSessionId)) {
    return ok(declaration.harnessSessionId);
  }
  const declared = harness?.sessions.declaredSession(declaration.extraArgs);
  if (declared !== undefined && !isGivenSessionId(declared)) {
    return err({ kind: "malformed", reason: "the declared session flag names an empty session id" });
  }
  return ok(declared);
}

/**
 * The resume or restart of a declaration, planned before anything is killed or started (§3.3). A
 * harness that takes an endpoint resumes only from a row with its loopback one, as a fresh start
 * does, so a restart refuses such a row with the seat still running.
 */
export function resumeLaunch(
  state: DeclarationsState,
  declaration: StoredDeclaration,
  options: { readonly requestedSessionId: string | undefined; readonly mode: "resume" | "restart" },
): Result<Launch, DeclarationsFailure> {
  const harness = state.harnesses.harnessOf(declaration.provider);
  if (options.mode === "restart" && harness?.sessions.resume === undefined) {
    if (isGivenSessionId(options.requestedSessionId)) {
      return err({ kind: "resumeRefused", reason: "this program has no session resume configuration" });
    }
    return freshLaunch(state, declaration);
  }
  const plan = planResume(declaration, { requestedSessionId: options.requestedSessionId, harness });
  if (!plan.ok) {
    return plan;
  }
  const refusal = endpointStartRefusal(declaration, harness);
  if (refusal !== undefined) {
    return err({ kind: "providerUntrusted", detail: refusal });
  }
  return ok({
    declaration,
    request: {
      seat: declaration.seat,
      provider: declaration.provider,
      workDir: declaration.workDir,
      model: declaration.model,
      effort: declaration.effort,
      extraArgs: plan.value.extraArgs,
      env: declaration.env,
      group: declaration.group,
      work: declaration.work,
      resumeSessionId: plan.value.sessionId,
      endpoint: endpointToSpawn(declaration, harness),
      mode: options.mode,
    },
    sessionId: plan.value.sessionId,
    warnings: plan.value.warnings,
  });
}

/**
 * How a resume or restart builds each attempt: from the row as it stands, while it still declares what
 * it did when the verb read it as `declared`. A row re-declared while the verb waited is refused rather
 * than resumed: the session the call or the row named belongs to the declaration the verb read, and
 * handed to another provider or folder it would name a conversation the seat never had. A session the
 * daemon recorded meanwhile, the one the stopping process ran, is no re-declaration: it is resumed.
 */
export function resumeLaunchFrom(
  state: DeclarationsState,
  declared: StoredDeclaration,
  options: { readonly requestedSessionId: string | undefined; readonly mode: "resume" | "restart" },
): LaunchFrom {
  return (declaration: StoredDeclaration): Result<Launch, DeclarationsFailure> => {
    if (isDeclaredAsBefore(state, { before: declared, now: declaration })) {
      return resumeLaunch(state, declaration, options);
    }
    return err({
      kind: "launchFailed",
      reason: `seat ${declared.seat} was re-declared while ${options.mode} waited to start it; nothing was started`,
    });
  };
}

/** How a fresh start, and recover, build each attempt from the row as it stands. */
export function freshLaunchFrom(state: DeclarationsState): LaunchFrom {
  return (declaration: StoredDeclaration): Result<Launch, DeclarationsFailure> =>
    freshLaunch(state, declaration);
}
