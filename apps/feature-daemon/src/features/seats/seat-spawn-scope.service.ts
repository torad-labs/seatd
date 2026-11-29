import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { CAP_NAMES, type CapAmounts, capAboveCeiling } from "#kernel/seat-caps.ts";
import type { SpawnRequest } from "./seat.types.ts";
import type { SeatGeneration } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import { scopeCapsOf } from "./seat-scope-caps.policy.ts";
import type {
  ContainmentCapabilities,
  ScopeCap,
  ScopeLaunch,
  ScopeLimits,
  SeatScopes,
} from "./seat-scopes.port.ts";
import type { SeatLimits, SpawnFailure } from "./seat-service-deps.port.ts";
import { errorReasonOf } from "./seat-spawn-cleanup.service.ts";
import type { ContainmentEnv } from "./spawn-env.policy.ts";

/*
 * The scope a spawn's process starts in: prepared for it, or for a pipe seat registered again, the one it has. What
 * this host's containment cannot hold is read from its capabilities here and nowhere else (.dev/plans/macos-support,
 * milestone 04): a spawn that asks a cap the host cannot hold is refused, and the daemon's own caps are left out where
 * they cannot be held, said once at start.
 */

/** Every cap a scope's limits may carry, in the order a refusal and the start's notice name them. */
const SCOPE_CAPS: readonly ScopeCap[] = [...CAP_NAMES, "memorySwapMax"];

function isHeld(capabilities: ContainmentCapabilities, cap: ScopeCap): boolean {
  return capabilities.enforcedCaps.includes(cap);
}

/** The limits with every cap this host cannot hold left out. */
function heldLimitsOf(limits: ScopeLimits, capabilities: ContainmentCapabilities): ScopeLimits {
  const held: { -readonly [Key in keyof ScopeLimits]: ScopeLimits[Key] } = { ...limits };
  for (const cap of SCOPE_CAPS) {
    if (!isHeld(capabilities, cap)) {
      delete held[cap];
    }
  }
  return held;
}

/**
 * Why a spawn that asks its own seat a cap this host cannot hold is refused, naming each such cap, or undefined when
 * the host holds every cap it asked. The caller asked for a bound, and starting the seat without it would be a
 * promise not kept.
 */
function capNotHeldOf(
  asked: CapAmounts | undefined,
  capabilities: ContainmentCapabilities,
): string | undefined {
  const unheld = CAP_NAMES.filter((cap) => asked?.[cap] !== undefined && !isHeld(capabilities, cap));
  if (unheld.length === 0) {
    return undefined;
  }
  return (
    `this host's containment cannot hold ${unheld.join(", ")} for a seat: it measures what a seat uses and ` +
    "does not bound it there, so ask without it"
  );
}

/**
 * Why a spawn's own caps are refused before anything is minted, so a refused spawn leaves no trace: one above the
 * daemon's ceiling, or one this host cannot hold. Undefined where every cap it asks may be given.
 */
export function capRefusalOf(
  request: Pick<SpawnRequest, "limits">,
  deps: {
    readonly limits: Pick<SeatLimits, "capCeilings">;
    readonly scopes: Pick<SeatScopes, "capabilities">;
  },
): SpawnFailure | undefined {
  const aboveCeiling = capAboveCeiling(request.limits ?? {}, deps.limits.capCeilings);
  if (aboveCeiling !== undefined) {
    return { kind: "capAboveCeiling", reason: aboveCeiling };
  }
  const notHeld = capNotHeldOf(request.limits, deps.scopes.capabilities);
  if (notHeld !== undefined) {
    return { kind: "capNotHeld", reason: notHeld };
  }
  return undefined;
}

/**
 * Says once, at start, which of the daemon's own caps for every seat this host cannot hold, so they are left out of
 * every seat's scope. Where every cap is held, as on Linux, it says nothing.
 */
export function reportUnheldDefaults(deps: {
  readonly scopes: Pick<SeatScopes, "capabilities">;
  readonly defaults: ScopeLimits;
  readonly logger: Logger;
}): void {
  const { capabilities } = deps.scopes;
  const unheld = SCOPE_CAPS.filter((cap) => deps.defaults[cap] !== undefined && !isHeld(capabilities, cap));
  if (unheld.length > 0) {
    deps.logger.warn(
      "this host's containment cannot hold these caps, so seats run without them and their use is measured only",
      { caps: unheld },
    );
  }
}

/** What a seat's containment sets on its program, for a seat in a scope; undefined for an uncapped one. */
export function containmentEnvOf(
  scopes: Pick<SeatScopes, "variables">,
  scope: ScopeLaunch | undefined,
): ContainmentEnv | undefined {
  if (scope === undefined) {
    return undefined;
  }
  return { variables: scopes.variables, env: scope.env };
}

/**
 * Scope preparation throws when the host cannot contain a seat and uncapped seats are not allowed.
 * Nothing launched, so the machine's failed-spawn path revokes the token and frees the name.
 */
export function prepareScope(
  generation: SeatGeneration,
  request: SpawnRequest,
): Result<ScopeLaunch | undefined, SpawnFailure> {
  const { core, seat } = generation;
  // A pipe seat its caller registers again runs on in the scope it already has.
  const kept = generation.runtime.external?.scope;
  if (kept !== undefined) {
    return ok(kept);
  }
  try {
    // The daemon's caps, with each one the spawn asked for in its place, and none this host cannot hold.
    const asked = { ...core.deps.limits.scopeLimits, ...scopeCapsOf(request.limits) };
    const limits = heldLimitsOf(asked, core.deps.scopes.capabilities);
    return ok(core.deps.scopes.prepare(seat, limits, { group: request.group }));
  } catch (preparationError) {
    const reason = errorReasonOf(preparationError);
    dispatch(generation, { kind: "spawnFailed", reason });
    return err({ kind: "launchFailed", reason });
  }
}

/** An automatic restoration records its scope before anything starts in it, or it may not start. */
export function recordRecoveryScope(
  generation: SeatGeneration,
  request: SpawnRequest,
  options: { readonly scope: ScopeLaunch | undefined },
): void {
  if (request.recoveryAttempt === undefined || options.scope === undefined) {
    return;
  }
  const isRecorded = generation.core.deps.recordRecoveryScope?.({
    seat: generation.seat,
    attempt: request.recoveryAttempt,
    scope: options.scope.scope,
  });
  if (isRecorded !== true) {
    throw new Error("automatic restoration no longer has authority to launch its scope");
  }
}
