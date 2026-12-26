import { channelKey, openMessage, sealMessage, tokenDigest } from "@seatd/host/private-channel";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { adoptionOf, launcherContext } from "@seatd/protocol/launcher-proof";
import { isVerbName, VERB_TABLE } from "@seatd/protocol/verbs";
import type { LauncherBinding } from "#kernel/launcher.repository.ts";
import type { ConnectionContext } from "./connection-context.types.ts";
import { targetSpellingOf } from "./dispatch-checks.service.ts";
import type { DispatchOutcome, DispatchRequest } from "./dispatch-outcome.types.ts";
import { childOf, matchesLife, registration } from "./launcher-peer.policy.ts";
import { extensionVerbOf } from "./verb-extensions.policy.ts";

const UNRESOLVED: DispatchOutcome = {
  kind: "refused",
  failure: { code: "PRINCIPAL_DENIED", reason: "launcher not verified; reconnect the original launcher" },
};

type Operation = "register" | "input" | "report" | "meter";

function operationOf(ctx: ConnectionContext, verb: string): Operation | undefined {
  if (!isVerbName(verb)) {
    return extensionVerbOf(ctx.features.extensions, verb)?.access.launcher;
  }
  const { access } = VERB_TABLE[verb];
  if (access.callers === "everyone") {
    return access.launcher;
  }
  return undefined;
}

/** Proof fields never reach the verb parser, extension handlers, or logs. */
function publicArguments(args: JsonObject | undefined): JsonObject | undefined {
  if (args?.launcherProof === undefined) {
    return args;
  }
  const { launcherProof, launcherGeneration, ...rest } = args;
  return rest;
}

function nextBinding(
  binding: LauncherBinding,
  facts: ProcessFacts,
  operation: Operation,
  args: JsonObject,
): LauncherBinding | undefined {
  const generation = args.launcherGeneration;
  const adopt = adoptionOf(args);
  if (
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < binding.generation
  ) {
    return undefined;
  }
  if (operation === "register" && adopt !== undefined) {
    if (
      (adopt.scope ?? null) !== binding.scope ||
      generation !== (adopt.replacement ?? 0) ||
      typeof adopt.pid !== "number"
    ) {
      return undefined;
    }
    return childOf(facts, binding, adopt.pid, generation);
  }
  if (operation === "report" && args.event === "replaced" && typeof args.pid === "number") {
    if (generation !== args.replacement || generation > binding.generation + 1) {
      return undefined;
    }
    return childOf(facts, binding, args.pid, generation);
  }
  return currentChild(binding, facts, operation, { args, generation });
}
function currentChild(
  binding: LauncherBinding,
  facts: ProcessFacts,
  operation: Operation,
  { args, generation }: { args: JsonObject; generation: number },
): LauncherBinding | undefined {
  if (generation !== binding.generation) {
    return undefined;
  }
  if (operation === "report" && args.event === "started" && typeof args.pid === "number") {
    // A very short-lived child may have already exited before its start report. It cannot be adopted then.
    if (facts.identity(args.pid).kind === "absent" && binding.childPid === null) {
      return { ...binding, childPid: args.pid };
    }
    return childOf(facts, binding, args.pid, generation);
  }
  if (operation === "meter" && args.pid !== binding.childPid) {
    return undefined;
  }
  return binding;
}

function isCurrent(current: LauncherBinding | undefined, bound: LauncherBinding): boolean {
  return (
    current?.secret === bound.secret &&
    current.generation === bound.generation &&
    current.childPid === bound.childPid &&
    current.childStart === bound.childStart
  );
}

async function withPlan(binding: LauncherBinding, result: JsonValue): Promise<LauncherBinding> {
  if (!isJsonObjectValue(result) || typeof result.token !== "string" || result.seat !== binding.seat) {
    throw new Error("missing registered launch");
  }
  let scope: string | null = null;
  if (typeof result.scope === "string") {
    ({ scope } = result);
  }
  return { ...binding, tokenDigest: await tokenDigest(result.token), scope };
}

const PROOF_LENGTH = 40;
interface Authored {
  readonly key: CryptoKey;
  readonly context: string;
  readonly binding: LauncherBinding;
}

async function author(
  ctx: ConnectionContext,
  verb: string,
  { fields, envelope }: { fields: JsonObject; envelope: JsonValue },
  binding: LauncherBinding,
): Promise<Authored | undefined> {
  const { challenge } = ctx.transport;
  if (challenge === undefined || !isJsonObjectValue(envelope)) {
    return undefined;
  }
  const { serial, proof } = envelope;
  if (
    typeof serial !== "number" ||
    !Number.isSafeInteger(serial) ||
    serial <= (ctx.launcherSerial ?? 0) ||
    typeof proof !== "string" ||
    proof.length !== PROOF_LENGTH
  ) {
    return undefined;
  }
  const key = await channelKey(binding.secret);
  const context = launcherContext(challenge, { serial, verb, args: fields });
  if ((await openMessage(key, { context, sealed: proof })) !== "") {
    return undefined;
  }
  ctx.launcherSerial = serial;
  return { key, context, binding };
}

async function bindingOf(
  ctx: ConnectionContext,
  seat: string,
  args: JsonObject,
  isFresh: boolean,
): Promise<LauncherBinding | undefined> {
  const { connector } = ctx.transport;
  if (ctx.launcherKey === undefined || connector === undefined) {
    return undefined;
  }
  if (isFresh) {
    return registration(seat, ctx.launcherKey, connector);
  }
  const token = adoptionOf(args)?.token ?? args.token;
  const current = ctx.features.launchControl?.bindings.get(seat);
  if (
    current !== undefined &&
    typeof token === "string" &&
    current.tokenDigest === (await tokenDigest(token))
  ) {
    return current;
  }
  return undefined;
}

async function legacyCall(
  ctx: ConnectionContext,
  request: DispatchRequest,
  seat: string,
  isFresh: boolean,
): Promise<DispatchOutcome> {
  const { launchControl } = ctx.features;
  if (ctx.launcherKey !== undefined || launchControl === undefined) {
    return UNRESOLVED;
  }
  if (!isFresh && launchControl.bindings.get(seat) !== undefined) {
    return UNRESOLVED;
  }
  const outcome = await ctx.dispatcher.execute(request);
  if (isFresh && outcome.kind === "reply") {
    launchControl.bindings.remove(seat);
  }
  return outcome;
}

async function dispatchWithLauncher(
  ctx: ConnectionContext,
  request: DispatchRequest,
): Promise<DispatchOutcome> {
  const { args, verb } = request;
  const operation = operationOf(ctx, verb);
  const { launchControl } = ctx.features;
  if (
    operation === undefined ||
    launchControl === undefined ||
    args === undefined ||
    typeof args.seat !== "string"
  ) {
    return ctx.dispatcher.execute(request);
  }
  const isFresh = operation === "register" && args.adopt === undefined;
  const { launcherProof: envelope, ...fields } = args;
  let { seat } = args;
  if (isVerbName(verb)) {
    seat = targetSpellingOf({ features: ctx.features, verb, args })?.seat ?? seat;
  }
  if (envelope === undefined) {
    return legacyCall(ctx, request, seat, isFresh);
  }
  const binding = await bindingOf(ctx, seat, args, isFresh);
  if (binding === undefined) {
    return UNRESOLVED;
  }
  const signed = await author(ctx, verb, { fields, envelope }, binding);
  if (signed === undefined) {
    return UNRESOLVED;
  }
  return executeSigned(ctx, request, signed, { operation, fields, isFresh, control: launchControl });
}

async function executeSigned(
  ctx: ConnectionContext,
  request: DispatchRequest,
  signed: Authored,
  {
    operation,
    fields,
    isFresh,
    control,
  }: {
    operation: Operation;
    fields: JsonObject;
    isFresh: boolean;
    control: NonNullable<ConnectionContext["features"]["launchControl"]>;
  },
): Promise<DispatchOutcome> {
  const { key, context, binding } = signed;
  const { bindings, facts } = control;
  const { connector, inspect } = ctx.transport;
  if (connector === undefined || inspect === undefined) {
    return UNRESOLVED;
  }
  const next = nextBinding(binding, facts, operation, fields);
  if (operation === "input" && (next === undefined || !isCurrent(bindings.get(binding.seat), binding))) {
    return {
      kind: "refused",
      failure: { code: "UNKNOWN_SEAT", reason: "launcher generation changed; refresh registration" },
    };
  }
  if (
    next === undefined ||
    request.connectionLost.aborted ||
    !matchesLife(connector, binding) ||
    !matchesLife(inspect(), binding) ||
    !(isFresh || isCurrent(bindings.get(binding.seat), binding))
  ) {
    return UNRESOLVED;
  }
  const outcome = await ctx.dispatcher.execute({ ...request, args: publicArguments(request.args) });
  if (outcome.kind !== "reply") {
    return outcome;
  }
  if (isFresh) {
    bindings.put(await withPlan(next, outcome.result));
  } else if (!isCurrent(bindings.get(binding.seat), binding)) {
    return {
      kind: "refused",
      failure: { code: "UNKNOWN_SEAT", reason: "launcher generation changed; refresh registration" },
    };
  } else if (next !== binding) {
    bindings.put(next);
  }
  return {
    kind: "reply",
    result: {
      launcherReply: await sealMessage(key, {
        context: `reply:${context}`,
        text: JSON.stringify(outcome.result),
      }),
    },
  };
}

export { dispatchWithLauncher, publicArguments };
