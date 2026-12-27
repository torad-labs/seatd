import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import { DECLARED_TARGET_VERBS } from "@seatd/protocol/verb-seat-rename";
import type { VerbArgumentMap, VerbName } from "@seatd/protocol/verb-set.types";
import { verbSpecOf } from "@seatd/protocol/verbs";
import { parseWaitTimeout } from "@seatd/protocol/waits";
import { invalidSeatNameFailure } from "@seatd/protocol/wire-refusals";
import type { Principal } from "#kernel/principal.ts";
import type { CallerRealm } from "#kernel/realm.types.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { FeaturePorts } from "./feature-ports.port.ts";
import type {
  ExtensionCall,
  ExtensionVerb,
  ImmediateExtensionCall,
  WaitingExtensionCall,
} from "./verb-extension.port.ts";
import { extensionAccessOf } from "./verb-extensions.policy.ts";
import { coreAuthorizationOf, needsSeatTarget, seatTextOf, targetOf } from "./verb-targets.policy.ts";
import { denialFailure } from "./wire-errors.policy.ts";

/**
 * The seat a verb's target reaches: a seat renamed while it runs answers to its new name as to the one its process
 * was launched under, which every feature keys it by (docs/architecture.md section 5). A verb whose target names a
 * declaration reaches it only while its process runs; once it ended, the declaration is under the new name.
 */
function reachedSeatOf(
  features: FeaturePorts,
  call: { readonly verb: VerbName; readonly seat: SeatName | undefined },
): SeatName | undefined {
  const { verb, seat } = call;
  if (seat === undefined) {
    return undefined;
  }
  const reached = features.seats.seatOf(seat);
  if (reached !== seat && DECLARED_TARGET_VERBS.has(verb) && !features.seats.isAlive(reached)) {
    return seat;
  }
  return reached;
}

/** The parsed arguments with their target the seat it reaches. */
function withTarget<Arguments>(
  parsed: Arguments,
  target: { readonly argument: string; readonly seat: SeatName },
): Arguments {
  return { ...parsed, [target.argument]: target.seat };
}

/**
 * The authorization a frame gets before its arguments are parsed, as the legacy authorizes before
 * the verb runs (`server/SocketServer.kt:1098-1109`): the target is the raw `seat` text when it is
 * a canonical name. An attach caller is refused a verb it may never call with
 * `PRINCIPAL_DENIED` whatever its arguments, so a malformed call does not teach it the argument
 * shape of a verb outside its reach (docs/cli-reference.md section 3.4). A caller the verb is open
 * to goes on to the parse, which answers `MALFORMED` for bad arguments.
 */
function stringPropertyOf(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  for (const [entryKey, entryValue] of Object.entries(value)) {
    if (entryKey === key && typeof entryValue === "string") {
      return entryValue;
    }
  }
  return undefined;
}

function outputPathOf(args: unknown): string | undefined {
  return stringPropertyOf(args, "outputLog") ?? stringPropertyOf(args, "path");
}

function partitionOf(args: unknown): string | undefined {
  return (
    stringPropertyOf(args, "group") ??
    stringPropertyOf(args, "workspace") ??
    stringPropertyOf(args, "workspaceId") ??
    stringPropertyOf(args, "name")
  );
}

function resolvedRealmContext(
  features: FeaturePorts,
  realm: CallerRealm | undefined,
  outputPath: string | undefined,
): { readonly realm: CallerRealm | undefined; readonly outputPath: string | undefined } {
  if (realm?.kind !== "scoped" || outputPath === undefined) {
    return { realm, outputPath };
  }
  const resolvePath = features.launchControl?.resolvePath;
  if (resolvePath === undefined) {
    return { realm, outputPath };
  }
  const resolvedOutput = resolvePath(outputPath) ?? outputPath;
  const { workspaceDir, ...rest } = realm;
  let resolvedWorkspace: string | undefined;
  if (workspaceDir !== undefined) {
    resolvedWorkspace = resolvePath(workspaceDir);
  }
  return {
    realm: { ...rest, ...(resolvedWorkspace !== undefined && { workspaceDir: resolvedWorkspace }) },
    outputPath: resolvedOutput,
  };
}

function refusalForRawVerb(request: {
  readonly features: FeaturePorts;
  readonly principal: Principal;
  readonly realm?: CallerRealm | undefined;
  readonly verb: VerbName;
  readonly args: JsonObject | undefined;
}): WireFailure | undefined {
  const { features, principal, realm, verb, args } = request;
  const target = reachedSeatOf(features, { verb, seat: targetOf(verb, args ?? {}) });
  const resolved = resolvedRealmContext(features, realm, outputPathOf(args));
  const authorization = features.access.authorize(
    coreAuthorizationOf({
      principal,
      realm: resolved.realm,
      verb,
      target,
      outputPath: resolved.outputPath,
      partition: partitionOf(args),
    }),
  );
  if (authorization.kind === "denied") {
    return denialFailure(authorization.denial, authorization.reason, {
      realmRefusal: authorization.realmRefusal,
    });
  }
  return undefined;
}

/**
 * The refusal a declaration verb gets for an isolated seat, which runs outside the declarations, whoever calls it.
 */
function isolationRefusalOf(
  features: FeaturePorts,
  call: { readonly verb: VerbName; readonly named: SeatName | undefined },
): WireFailure | undefined {
  const { verb, named } = call;
  if (
    named !== undefined &&
    ["declare", "start", "resume", "restart"].includes(verb) &&
    features.seats.isIsolated?.(named) === true
  ) {
    return { code: "BACKEND_DENIED", reason: "isolated seats cannot use declarations" };
  }
  if (
    verb === "recover" &&
    features.seats.list().some((row) => features.seats.isIsolated?.(row.seat) === true)
  ) {
    return { code: "BACKEND_DENIED", reason: "end isolated seats before declaration recovery" };
  }
  return undefined;
}

/**
 * The pre-check once a core verb's arguments parsed: the seat-name validity and the authorization
 * the dispatch re-runs before executing.
 */
function refusalForParsedVerb(request: {
  readonly features: FeaturePorts;
  readonly principal: Principal;
  readonly realm?: CallerRealm | undefined;
  readonly verb: VerbName;
  readonly parsed: unknown;
}): WireFailure | undefined {
  const { features, principal, realm, verb, parsed } = request;
  const named = targetOf(verb, parsed);
  if (named === undefined && needsSeatTarget(verb, parsed)) {
    return invalidSeatNameFailure(seatTextOf(verb, parsed));
  }
  const target = reachedSeatOf(features, { verb, seat: named });
  const isolation = isolationRefusalOf(features, { verb, named });
  if (isolation !== undefined) {
    return isolation;
  }
  const resolved = resolvedRealmContext(features, realm, outputPathOf(parsed));
  const authorization = features.access.authorize(
    coreAuthorizationOf({
      principal,
      realm: resolved.realm,
      verb,
      target,
      outputPath: resolved.outputPath,
      partition: partitionOf(parsed),
    }),
  );
  if (authorization.kind === "denied") {
    return denialFailure(authorization.denial, authorization.reason, {
      realmRefusal: authorization.realmRefusal,
    });
  }
  return undefined;
}

function isWaitingCall(call: ExtensionCall): call is WaitingExtensionCall {
  return "wait" in call;
}

/** An extension's call that passed its checks: one that answers at once, or one that waits, with its deadline. */
export type CheckedExtensionCall =
  | { readonly kind: "immediate"; readonly call: ImmediateExtensionCall }
  | { readonly kind: "waiting"; readonly call: WaitingExtensionCall; readonly timeoutMs: number };

/**
 * An extension verb's authorization, by the access the verb declares and on the target its extension reads from
 * the raw arguments, then its parse. A caller the verb is closed to hears PRINCIPAL_DENIED before any MALFORMED,
 * as for a core verb, and the target does not depend on the parse, so one check covers both. A waiting call's
 * deadline is read from its `timeoutMs` after the extension's own parse, and a bad one is MALFORMED
 * too (docs/agent-integration.md, Waiting verbs).
 */
export function checkExtensionVerb(request: {
  readonly features: FeaturePorts;
  readonly principal: Principal;
  readonly realm?: CallerRealm | undefined;
  readonly verb: string;
  readonly extensionVerb: ExtensionVerb;
  readonly args: JsonObject | undefined;
}): Result<CheckedExtensionCall, WireFailure> {
  const { features, principal, realm, verb, extensionVerb, args } = request;
  const resolved = resolvedRealmContext(features, realm, outputPathOf(args));
  const authorization = features.access.authorize({
    principal,
    verb,
    access: extensionAccessOf(extensionVerb, args),
    target: extensionVerb.targetOf(principal, args),
    ...(resolved.realm !== undefined && { realm: resolved.realm }),
    ...(resolved.outputPath !== undefined && { outputPath: resolved.outputPath }),
    ...(partitionOf(args) !== undefined && { partition: partitionOf(args) }),
  });
  if (authorization.kind === "denied") {
    return err(
      denialFailure(authorization.denial, authorization.reason, {
        realmRefusal: authorization.realmRefusal,
      }),
    );
  }
  const parsed = extensionVerb.parse(args);
  if (!parsed.ok) {
    return err({ code: "MALFORMED", reason: parsed.error });
  }
  const call = parsed.value;
  if (!isWaitingCall(call)) {
    return ok({ kind: "immediate", call });
  }
  const timeout = parseWaitTimeout(args);
  if (!timeout.ok) {
    return err(timeout.error);
  }
  return ok({ kind: "waiting", call, timeoutMs: timeout.value });
}

/**
 * A core verb's checks in the order a frame meets them: the raw authorization, the parse, then the
 * seat-name validity and the authorization again on what parsed. The first refusal is the failure;
 * a call that passes all of them yields its parsed arguments. The quiesce and spawn-admission
 * gates are not here, because the connection's machine has no gate input and `execute` answers
 * those refusals on the authorized path.
 */
export function parseCoreVerb<Name extends VerbName>(request: {
  readonly features: FeaturePorts;
  readonly principal: Principal;
  readonly realm?: CallerRealm | undefined;
  readonly verb: Name;
  readonly args: JsonObject | undefined;
}): Result<VerbArgumentMap[Name], WireFailure> {
  const { features, principal, realm, verb, args } = request;
  // Authorization runs before the parse, so a caller the verb is closed to hears PRINCIPAL_DENIED
  // whatever its arguments, never the MALFORMED that would teach it their shape.
  const denial = refusalForRawVerb({ features, principal, realm, verb, args });
  if (denial !== undefined) {
    return err(denial);
  }
  const parsed = verbSpecOf(verb).parseArguments(args);
  if (!parsed.ok) {
    return err({ code: "MALFORMED", reason: parsed.error.reason });
  }
  const refusal = refusalForParsedVerb({ features, principal, realm, verb, parsed: parsed.value });
  if (refusal !== undefined) {
    return err(refusal);
  }
  // Messaging needs the original address as well as the authorized seat: only an explicit id pins delivery.
  if (verb === "sendMessage") {
    return ok(parsed.value);
  }
  const spelling = targetSpellingOf({ features, verb, args: parsed.value });
  const { targetArgument } = verbSpecOf(verb);
  if (spelling === undefined || targetArgument === undefined) {
    return ok(parsed.value);
  }
  return ok(withTarget(parsed.value, { argument: targetArgument, seat: spelling.seat }));
}

/**
 * How a call spelled the seat it reaches, when that is not the name the seat was launched under: a seat renamed
 * while it runs, named by its new name. The reply names the seat as the call did, and a stream it opens labels
 * its frames so, since a client matches frames to the seat it asked for.
 */
export function targetSpellingOf(request: {
  readonly features: FeaturePorts;
  readonly verb: VerbName;
  readonly args: unknown;
}): { readonly seat: SeatName; readonly spelled: SeatName } | undefined {
  const { features, verb, args } = request;
  const spelled = targetOf(verb, args);
  const seat = reachedSeatOf(features, { verb, seat: spelled });
  if (spelled === undefined || seat === undefined || seat === spelled) {
    return undefined;
  }
  return { seat, spelled };
}
