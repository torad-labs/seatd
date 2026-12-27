import { REFUSAL_REASON } from "@seatd/protocol/error-codes";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { CapacityWaitArguments } from "@seatd/protocol/verb-capacity-wait";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { type WaitingVerbContext, type WaitingVerbHandler, waitingHandlerOf } from "#kernel/verb-handler.ts";
import type {
  CapacityReading,
  CapacityWaitOutcome,
  CapacityWaitRequest,
} from "./seat-capacity-wait.types.ts";

/** The capacity block: the seats a caller waits on for a slot. */
interface CapacityVerbPorts {
  readonly seats: { waitCapacity(request: CapacityWaitRequest): Promise<CapacityWaitOutcome> };
}

/** The wire's `waitCapacity` result, which a client reads with `CAPACITY_WAIT_VERB.readResult`. */
function resultOf(answered: {
  readonly kind: "available" | "full";
  readonly reading: CapacityReading;
  readonly hasWaited: boolean;
}): JsonObject {
  const { reading, hasWaited } = answered;
  return {
    state: answered.kind,
    occupied: reading.occupied,
    survivors: reading.survivors,
    maxSeats: reading.maxSeats,
    survivorsKnown: reading.isSurvivorSetKnown,
    waited: hasWaited,
    waiters: reading.waiters,
  };
}

async function runWaitCapacity(
  context: WaitingVerbContext<CapacityVerbPorts>,
  args: CapacityWaitArguments,
): Promise<VerbReply> {
  const outcome = await context.features.seats.waitCapacity({
    timeoutMs: args.timeoutMs,
    connectionLost: context.connectionLost,
  });
  if (outcome.kind === "dropped") {
    // The caller's connection closed: no one hears this, and nothing is kept for it.
    return { kind: "refused", failure: { code: "BACKEND_DENIED", reason: "the waiter's connection closed" } };
  }
  if (outcome.kind === "quiesced") {
    // The quiesce's own refusal, which a caller arriving after it gets from the gate: the next daemon answers.
    return { kind: "refused", failure: { code: "BACKEND_DENIED", reason: REFUSAL_REASON.quiesced } };
  }
  return { kind: "reply", result: resultOf(outcome) };
}

interface CapacityVerbs {
  readonly waitCapacity: WaitingVerbHandler<CapacityWaitArguments, VerbReply>;
}

/** `waitCapacity` (docs/architecture.md, "Waiting for a seat slot"). */
export function capacityVerbs(features: CapacityVerbPorts): CapacityVerbs {
  return { waitCapacity: waitingHandlerOf(features, { run: runWaitCapacity }) };
}
