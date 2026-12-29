import type { EndpointCapability } from "@seatd/program/capabilities";
import { capLaunchKey, resolveCapabilityAction } from "./cluster-order.policy.ts";
import { bareActionName } from "./endpoint-evidence.policy.ts";
import type { Lifetime, Live } from "./lifetime.types.ts";
import type { Admission, Cut, Request } from "./reactions.types.ts";
import { digest } from "./values.policy.ts";

interface Delivery {
  id: string;
  request: Request;
}
/** What one launch key opens: the run's only endpoint, or one capability of its cluster. */
interface ConfinedGrant {
  readonly key: string;
  readonly row: Lifetime;
  readonly cap: EndpointCapability | undefined;
}

const seatLength = 16;

function capabilityFor(row: Lifetime, key: string): EndpointCapability | undefined {
  for (const cap of row.plan.caps ?? []) {
    if (
      cap.kind !== "service" &&
      cap.kind !== "daemon-stream" &&
      cap.endpoint.confinement?.provider === "wasm-v1" &&
      capLaunchKey(row.key, cap.id) === key
    ) {
      return cap;
    }
  }
}

function liveOf({ row, cap }: ConfinedGrant): Live | undefined {
  if (cap === undefined) {
    return row.live;
  }
  const live = row.capLives?.[cap.id];
  if (live?.kind === "transform-wasm" || live?.kind === "pipe-tool") {
    return live;
  }
}

/** The sent request as its receiver gets it: a capability's is bound to that capability, not to its cluster. */
function addressed(grant: ConfinedGrant, { request }: Cut): Request | undefined {
  const { cap, row } = grant;
  if (cap === undefined || request === undefined) {
    return request;
  }
  const live = liveOf(grant);
  if (live && resolveCapabilityAction(row.plan.caps ?? [], request.action)?.capability.id === cap.id) {
    return { ...request, binding: live.binding };
  }
}

function receiver(grant: ConfinedGrant, admission: Admission, request: Request): void {
  const { cap, key, row } = grant;
  const live = liveOf(grant);
  if (
    !live ||
    live.seat !== key.slice(0, seatLength) ||
    !live.source ||
    !live.episode ||
    !Number.isSafeInteger(live.child) ||
    live.child < 1 ||
    !Number.isSafeInteger(live.attempt) ||
    live.attempt < 1 ||
    (cap === undefined && !Bun.deepEquals(live.binding, admission.binding, true)) ||
    !Bun.deepEquals(live.binding, request.binding, true)
  ) {
    throw new Error("Unbound confined receiver");
  }
  if (
    admission.run !== row.run ||
    admission.principal !== "host" ||
    admission.launchKey !== row.key ||
    admission.input !== row.subject ||
    admission.version !== request.inputVersion ||
    !Bun.deepEquals(admission.plan, row.plan, true) ||
    !Bun.deepEquals(admission.ticket, row.ticket, true) ||
    !Bun.deepEquals(request.ticket, row.ticket, true)
  ) {
    throw new Error("Conflicting confined admission");
  }
}

function checkDelivery(delivery: Delivery, expected: Request): void {
  if (
    bareActionName(expected.action) !== "transform" ||
    delivery.id !== digest([expected.run, expected.operation]) ||
    !Bun.deepEquals(delivery.request, expected, true)
  ) {
    throw new Error("Conflicting confined request");
  }
}

const CHECK_PASSED = "check.passed";

/** A finished transform's outcome: the plain check's, or the first its contract declares where that is not one. */
function finishedOutcome({ plan }: Lifetime, action: string): string {
  const declared = Object.keys(plan.objective.contract?.effects[action]?.outcomes ?? {});
  const [first = CHECK_PASSED] = declared;
  if (declared.includes(CHECK_PASSED)) {
    return CHECK_PASSED;
  }
  return first;
}

export type { ConfinedGrant, Delivery };
export { addressed, capabilityFor, checkDelivery, finishedOutcome, liveOf, receiver };
