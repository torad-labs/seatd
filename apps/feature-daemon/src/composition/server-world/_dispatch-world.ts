import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { VerbName } from "@seatd/protocol/verb-set.types";
import type { StoredDeclaration } from "#features/declarations/declaration.types.ts";
import type { DeliveryStateKind, StoredDelivery } from "#features/messaging/delivery.types.ts";
import { type Principal, parseRoleName } from "#kernel/principal.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createDispatcher, type Dispatcher, type DispatchOutcome } from "#server/dispatch.service.ts";
import {
  createMemoryFeatures,
  type MemoryFeatures,
  type MemoryFeaturesOptions,
} from "./feature-ports.memory.ts";

const DELIVERY_STATES: readonly DeliveryStateKind[] = [
  "queued",
  "actuating",
  "actuated",
  "confirmed",
  "unverifiable",
  "failed",
];
const SETTLE_TURNS = 20;
const QUEUED_AT_MS = 1000;

/** A configured role's principal, by the name `SEATD_ROLES` would give it. */
function roleOf(raw: string): Principal {
  const parsed = parseRoleName(raw);
  if (!parsed.ok) {
    throw new Error(`test role name ${raw} is not valid`);
  }
  return { kind: "role", role: parsed.value };
}

/** An outcome as its caller reads it once its frame is written: a handed reply delivers its handover and is a reply. */
async function writtenOutcome(outcome: Promise<DispatchOutcome>): Promise<DispatchOutcome> {
  const answered = await outcome;
  if (answered.kind !== "handedReply") {
    return answered;
  }
  answered.handover.claim()?.delivered();
  return { kind: "reply", result: answered.result };
}

export function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

export const host: Principal = { kind: "host" };
export const gym: Principal = roleOf("gym");
export const orchestrator: Principal = roleOf("orchestrator");
export const builder = seatNamed("builder-a");
export const reviewer = seatNamed("reviewer-b");
export const asBuilder: Principal = { kind: "seat", seat: builder };
export const attached: Principal = { kind: "attach", seat: builder, mintId: "mint-under-test" };

export const WAKE_TEXT = "seat lifecycle wake — reply ok\r";
/** One principal's way of calling the dispatcher. */
export interface Caller {
  run(verb: string, args: JsonObject | undefined): Promise<DispatchOutcome>;
}

export interface Harness extends Caller {
  readonly features: MemoryFeatures;
  readonly dispatcher: Dispatcher;
  /** The same dispatcher, spoken to as another principal. */
  as(principal: Principal): Caller;
}

/** The dispatcher over the real feature services, with fakes only where the daemon meets the machine. */
export function harness(options?: MemoryFeaturesOptions): Harness {
  const features = createMemoryFeatures(options);
  const dispatcher = createDispatcher({
    features: features.ports,
    clock: features.clock,
    logger: features.logger,
  });
  /** The connection every call of the harness comes on, which it never drops. */
  const connectionLost: AbortSignal = new AbortController().signal;
  return {
    features,
    dispatcher,
    run: (verb: string, args: JsonObject | undefined): Promise<DispatchOutcome> =>
      writtenOutcome(dispatcher.execute({ principal: host, verb, args, connectionLost })),
    as: (principal: Principal): Caller => ({
      run: (verb: string, args: JsonObject | undefined): Promise<DispatchOutcome> =>
        writtenOutcome(dispatcher.execute({ principal, verb, args, connectionLost })),
    }),
  };
}

/** Every delivery the outbox holds, in any state. */
export function outbox(world: Harness): readonly StoredDelivery[] {
  return DELIVERY_STATES.flatMap((state) => world.features.deliveries.listByState(state));
}

/** What the caller typed into the seat's terminal, the screen's own replies left out. */
export function typedInto(world: Harness, seat: SeatName): string {
  const process = world.features.processOf(seat);
  const decoder = new TextDecoder();
  const replies = new Set(process.replies);
  return process.written
    .filter((chunk) => !replies.has(chunk))
    .map((chunk) => decoder.decode(chunk))
    .join("");
}

export async function settle(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

/** Whether a JSON value is an object, which neither null nor an array is. */
export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function replyOf(outcome: DispatchOutcome): JsonObject {
  if (outcome.kind !== "reply") {
    throw new Error(`expected a reply, got ${outcome.kind}: ${JSON.stringify(outcome)}`);
  }
  const { result } = outcome;
  if (!isJsonObject(result)) {
    throw new Error("expected an object result");
  }
  return result;
}

export function refusalOf(outcome: DispatchOutcome): WireFailure {
  if (outcome.kind !== "refused") {
    throw new Error(`expected a refusal, got ${outcome.kind}`);
  }
  return outcome.failure;
}

export function arrayAt(object: JsonObject, key: string): readonly JsonValue[] {
  const value = object[key];
  if (!Array.isArray(value)) {
    throw new Error(`expected ${key} to be an array`);
  }
  return value;
}

export function objectAt(object: JsonObject, key: string): JsonObject {
  const value = object[key];
  if (!isJsonObject(value)) {
    throw new Error(`expected ${key} to be an object`);
  }
  return value;
}

export function stringAt(object: JsonObject, key: string): string {
  const value = object[key];
  if (typeof value !== "string") {
    throw new Error(`expected ${key} to be a string`);
  }
  return value;
}

/** Orders text by UTF-16 code unit, as `sort()` with no comparator does. */
export function compareText(left: string, right: string): -1 | 0 | 1 {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

export function declaredBuilder(world: Harness): StoredDeclaration {
  const read = world.features.declarations.get("builder-a");
  if (!read.ok) {
    throw new Error(`builder-a is not declared: ${read.error.kind}`);
  }
  return read.value;
}

export const DECLARE_ARGS: JsonObject = { seat: "builder-a", provider: "claude", workDir: "/home/m/x" };

/** Every new verb with arguments that parse, so a gate that refuses all of them can be checked. */
export const FLEET_CALLS: readonly { readonly verb: string; readonly args: JsonObject | undefined }[] = [
  { verb: "declare", args: DECLARE_ARGS },
  { verb: "undeclare", args: { seat: "builder-a" } },
  { verb: "start", args: { seat: "builder-a" } },
  { verb: "stop", args: { seat: "builder-a" } },
  { verb: "resume", args: { seat: "builder-a" } },
  { verb: "restart", args: { seat: "builder-a" } },
  { verb: "recover", args: undefined },
  { verb: "sendMessage", args: { seat: "builder-a", text: "hello there" } },
  { verb: "deliveryStatus", args: { messageId: "message-1" } },
  { verb: "status", args: { seat: "builder-a" } },
];

export type FleetVerb = VerbName;

export interface FleetStep {
  readonly verb: FleetVerb;
  readonly outcome: DispatchOutcome;
}

/**
 * Every fleet verb, in an order where each one has what it needs: a declaration to start, a live
 * seat to message and stop, a pinned session to resume. Each step answers what it answered.
 */
export async function fleetTour(
  run: (verb: string, args: JsonObject | undefined) => Promise<DispatchOutcome>,
): Promise<readonly FleetStep[]> {
  const answered: FleetStep[] = [];
  const step = async (verb: FleetVerb, args?: JsonObject): Promise<DispatchOutcome> => {
    const outcome = await run(verb, args);
    answered.push({ verb, outcome });
    return outcome;
  };
  await step("declare", DECLARE_ARGS);
  await step("start", { seat: "builder-a" });
  const sent = await step("sendMessage", { seat: "builder-a", text: "hello there", idempotencyKey: "k" });
  let messageId = "never-sent";
  if (sent.kind === "reply") {
    messageId = stringAt(replyOf(sent), "messageId");
  }
  await step("deliveryStatus", { messageId });
  await step("status", { seat: "builder-a" });
  await step("stop", { seat: "builder-a" });
  await step("resume", { seat: "builder-a" });
  await step("restart", { seat: "builder-a" });
  await step("recover");
  await step("undeclare", { seat: "builder-a" });
  return answered;
}

export function queuedRow(): StoredDelivery {
  return {
    messageId: "message-9",
    sender: "gym",
    recipient: builder,
    text: "gym: hello there",
    normalizedHash: "gym: hello there",
    idempotencyKey: undefined,
    state: "queued",
    attempts: 0,
    failureReason: undefined,
    baselineBytes: undefined,
    priorMatches: 0,
    enqueuedAt: QUEUED_AT_MS,
    updatedAt: QUEUED_AT_MS,
    screenHash: undefined,
    actuatedAt: undefined,
  };
}
