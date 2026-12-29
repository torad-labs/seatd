import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { VerbName } from "@seatd/protocol/verb-set.types";
import { isVerbName } from "@seatd/protocol/verbs";
import type { VerbsInFlight } from "#features/daemon/daemon.types.ts";
import { createInFlightTracker, type InFlightTracker } from "#features/daemon/in-flight.service.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { Principal } from "#kernel/principal.ts";
import type { CallerRealm } from "#kernel/realm.types.ts";
import { returnUnclaimed } from "#kernel/reply-handover.ts";
import { checkExtensionVerb, parseCoreVerb, targetSpellingOf } from "./dispatch-checks.service.ts";
import type { DispatchOutcome, DispatchRequest } from "./dispatch-outcome.types.ts";
import type { WaitSession } from "./extension-waits.service.ts";
import type { CoreVerbRunners, FeaturePorts } from "./feature-ports.port.ts";
import { spelledAsCalled } from "./target-spelling.policy.ts";
import { enrichUnknownSeatFailure, targetInUnknownSeatReason } from "./unknown-seat-detail.policy.ts";
import { extensionVerbOf } from "./verb-extensions.policy.ts";
import { seatTextOf, targetOf } from "./verb-targets.policy.ts";
import { runWaitingCall } from "./waiting-call.service.ts";
import {
  quiesceGateFailure,
  quiesceRefusedFailure,
  spawnAdmissionFailure,
  unknownVerbFailure,
} from "./wire-errors.policy.ts";

/** The two gates the daemon's shutdown closes: every verb at quiesce, and seat launches before it. */
interface DispatchGates {
  isVerbRefused: boolean;
  isAdmissionClosed: boolean;
}

/**
 * What one dispatcher runs against: the feature ports, time and the log its waiting calls use, its gates,
 * the count of verbs in flight, and the session of every waiting call that runs.
 */
interface DispatchRuntime {
  readonly features: FeaturePorts;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly gates: DispatchGates;
  readonly inFlight: InFlightTracker;
  readonly sessions: Set<WaitSession>;
}

/**
 * A running extension's verb takes a core verb's steps in the same order: the class check before
 * the parse, the parse, the quiesce gate, then the call (docs/architecture.md section 6.3). It
 * never launches a seat, so the admission gate does not apply. A verb no extension serves is unknown.
 * A waiting call runs until it answers (docs/agent-integration.md, Waiting verbs); any other answers at once.
 */
function executeExtensionVerb(
  runtime: DispatchRuntime,
  request: DispatchRequest,
): DispatchOutcome | Promise<DispatchOutcome> {
  const { features, gates, inFlight } = runtime;
  const { principal, realm, verb, args } = request;
  const extensionVerb = extensionVerbOf(features.extensions, verb);
  if (extensionVerb === undefined) {
    return { kind: "refused", failure: unknownVerbFailure(verb) };
  }
  const checked = checkExtensionVerb({ features, principal, realm, verb, extensionVerb, args });
  if (!checked.ok) {
    return { kind: "refused", failure: checked.error };
  }
  if (gates.isVerbRefused || features.daemon.isQuiesced()) {
    return { kind: "refused", failure: quiesceGateFailure() };
  }
  if (checked.value.kind === "waiting") {
    return runWaitingCall(runtime, { request, call: checked.value.call, timeoutMs: checked.value.timeoutMs });
  }
  const leave = inFlight.enter(verb);
  try {
    const ran = checked.value.call.run(principal);
    if (ran.ok) {
      return { kind: "reply", result: ran.value };
    }
    return { kind: "refused", failure: ran.error };
  } finally {
    leave();
  }
}

async function runQuiesce(features: FeaturePorts): Promise<DispatchOutcome> {
  const outcome = await features.daemon.quiesce();
  if (!outcome.ok) {
    return { kind: "refused", failure: quiesceRefusedFailure(outcome.error.state) };
  }
  let result: JsonObject = { quiesced: true };
  if (outcome.value.isForced) {
    result = { quiesced: true, forced: true };
  }
  return { kind: "reply", result };
}

/** The refusal a closed gate answers a call with, or undefined when the call may go on. */
function gateRefusalOf(
  runtime: DispatchRuntime,
  call: { readonly verb: VerbName; readonly isSeatLaunch: boolean; readonly isHandedWorkEnd: boolean },
): WireFailure | undefined {
  const { features, gates } = runtime;
  const isTakenAtQuiesce = call.verb === "quiesce" || call.isHandedWorkEnd;
  if (!isTakenAtQuiesce && (gates.isVerbRefused || features.daemon.isQuiesced())) {
    return quiesceGateFailure();
  }
  if (call.isSeatLaunch && gates.isAdmissionClosed) {
    return spawnAdmissionFailure();
  }
  return undefined;
}

function withUnknownSeatDetail(
  runtime: DispatchRuntime,
  call: { readonly verb: VerbName; readonly rawArgs: JsonObject | undefined; readonly resolvedArgs: unknown },
  outcome: DispatchOutcome,
): DispatchOutcome {
  if (outcome.kind !== "refused" || outcome.failure.code !== "UNKNOWN_SEAT") {
    return outcome;
  }
  const { features, clock } = runtime;
  let rawTarget = seatTextOf(call.verb, call.rawArgs);
  if (rawTarget.length === 0) {
    rawTarget = targetInUnknownSeatReason(outcome.failure.reason);
  }
  if (rawTarget.length === 0) {
    return outcome;
  }
  const resolvedSeat = targetOf(call.verb, call.resolvedArgs);
  const isLiveSeat = resolvedSeat !== undefined && features.seats.isAlive(resolvedSeat);
  const isLivePipeSeat = isLiveSeat && features.seats.isPipeSeat(resolvedSeat);
  const liveNames = features.seats
    .list()
    .filter((row) => !row.hasExited)
    .map((row) => row.name);
  return {
    kind: "refused",
    failure: enrichUnknownSeatFailure({
      failure: outcome.failure,
      rawTarget,
      nowMs: clock.now(),
      exited: features.seats.exitedFacts?.(rawTarget),
      liveNames,
      isLiveSeat,
      isLivePipeSeat,
    }),
  };
}

async function executeCoreVerb<Name extends VerbName>(
  runtime: DispatchRuntime,
  call: { readonly verb: Name; readonly request: DispatchRequest },
): Promise<DispatchOutcome> {
  const { features, inFlight } = runtime;
  const { verb, request } = call;
  const { principal, realm, args } = request;
  const parsed = parseCoreVerb({ features, principal, realm, verb, args });
  if (!parsed.ok) {
    return { kind: "refused", failure: parsed.error };
  }
  // A waiting verb's handler runs as any other; the record's type is what holds each waiting verb to one.
  const runners: CoreVerbRunners = features.verbs;
  const handler = runners[verb];
  const isSeatLaunch = handler.launchesSeat(parsed.value);
  const isHandedWorkEnd = handler.endsHandedWork(parsed.value);
  const gateRefusal = gateRefusalOf(runtime, { verb, isSeatLaunch, isHandedWorkEnd });
  if (gateRefusal !== undefined) {
    return { kind: "refused", failure: gateRefusal };
  }
  if (verb === "quiesce") {
    return runQuiesce(features);
  }
  const leave = inFlight.enter(verb);
  let ran: DispatchOutcome;
  try {
    ran = await handler.run({
      principal,
      ...(realm !== undefined && { realm }),
      args: parsed.value,
      connectionLost: request.connectionLost,
    });
  } catch (error) {
    leave();
    throw error;
  }
  try {
    leave();
    const spelled = spelledAsCalled(ran, { verb, spelling: targetSpellingOf({ features, verb, args }) });
    return withUnknownSeatDetail(runtime, { verb, rawArgs: args, resolvedArgs: parsed.value }, spelled);
  } catch (error) {
    // The dispatch owns the answer until it returns it: a handover it held goes back with the throw.
    returnUnclaimed(ran);
    throw error;
  }
}

/**
 * Always a promise, so a throw from an extension's own code is a rejection as a core verb's is: the
 * extension verb runs in the executor, which turns a throw into a rejection and runs at once, and a
 * waiting call's promise is followed.
 */
function executeVerb(runtime: DispatchRuntime, request: DispatchRequest): Promise<DispatchOutcome> {
  const { verb } = request;
  if (isVerbName(verb)) {
    return executeCoreVerb(runtime, { verb, request });
  }
  return new Promise<DispatchOutcome>((resolve) => {
    resolve(executeExtensionVerb(runtime, request));
  });
}

export type { DispatchOutcome } from "./dispatch-outcome.types.ts";

export interface DispatcherDeps {
  readonly features: FeaturePorts;
  /** The deadlines of waiting extension calls. */
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface Dispatcher {
  execute(request: DispatchRequest): Promise<DispatchOutcome>;
  /**
   * Closes the quiesce gate, and ends every waiting call, an extension's or a caller waiting on a seat or for
   * memory, with the quiesce's refusal, so none holds the drain.
   */
  refuseVerbs(): void;
  closeAdmission(): void;
  inFlightSettled(): Promise<void>;
  verbsInFlight(): VerbsInFlight;
}

/**
 * The verb layer (docs/agent-integration.md section 3): one handler per verb, routed through the daemon's
 * record of core verbs keyed by the protocol's table (`verb-runners.service.ts`), the quiesce and
 * spawn-admission gates, and in-flight tracking that leaves the quiesce verb itself uncounted.
 * Authorization is re-checked here so a direct call gets the same refusal as the connection's
 * pre-check; the connection still authorizes first to feed its machine.
 */
export function createDispatcher(deps: DispatcherDeps): Dispatcher {
  const runtime: DispatchRuntime = {
    features: deps.features,
    clock: deps.clock,
    logger: deps.logger,
    gates: { isVerbRefused: false, isAdmissionClosed: false },
    inFlight: createInFlightTracker(),
    sessions: new Set(),
  };
  return {
    execute: (request: DispatchRequest): Promise<DispatchOutcome> => executeVerb(runtime, request),
    refuseVerbs: (): void => {
      runtime.gates.isVerbRefused = true;
      for (const session of [...runtime.sessions]) {
        session.end("quiesced");
      }
      runtime.features.seats.endWaits();
      runtime.features.hostMemory.endWaits();
    },
    closeAdmission: (): void => {
      runtime.gates.isAdmissionClosed = true;
    },
    inFlightSettled: (): Promise<void> => runtime.inFlight.settled(),
    verbsInFlight: (): VerbsInFlight => runtime.inFlight.verbs(),
  };
}

/**
 * The connection's pre-check for its machine: every refusal a frame the guard admitted gets before
 * it may run, for a core verb or a running extension's, or undefined when it may. The quiesce and
 * spawn-admission gates stay in `execute`, because the machine has no gate input and the dispatch
 * answers those refusals on the authorized path.
 */
export function precheckVerb(request: {
  readonly features: FeaturePorts;
  readonly principal: Principal;
  readonly realm?: CallerRealm | undefined;
  readonly verb: string;
  readonly args: JsonObject | undefined;
}): WireFailure | undefined {
  const { features, principal, realm, verb, args } = request;
  if (!isVerbName(verb)) {
    const extensionVerb = extensionVerbOf(features.extensions, verb);
    if (extensionVerb === undefined) {
      return unknownVerbFailure(verb);
    }
    const checked = checkExtensionVerb({ features, principal, realm, verb, extensionVerb, args });
    if (checked.ok) {
      return undefined;
    }
    return checked.error;
  }
  const parsed = parseCoreVerb({ features, principal, realm, verb, args });
  if (parsed.ok) {
    return undefined;
  }
  return parsed.error;
}
