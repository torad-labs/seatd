import { channelKey, openMessage, sealMessage, tokenDigest } from "@seatd/host/private-channel";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { adoptionOf, launcherContext } from "@seatd/protocol/launcher-proof";
import { isVerbName, VERB_TABLE } from "@seatd/protocol/verbs";
import type { LauncherBinding } from "#kernel/launcher.repository.ts";
import type { ConnectionContext } from "./connection-context.types.ts";
import { targetSpellingOf } from "./dispatch-checks.service.ts";
import type { DispatchOutcome, DispatchRequest } from "./dispatch-outcome.types.ts";
import { advanceChild, isOwnerPeer, newLineage } from "./launch-lineage.service.ts";
import { isCurrent, matchesLife, nextBinding, type Operation, registration } from "./launcher-peer.policy.ts";
import { extensionAccessOf, extensionVerbOf } from "./verb-extensions.policy.ts";

const UNRESOLVED: DispatchOutcome = {
  kind: "refused",
  failure: { code: "PRINCIPAL_DENIED", reason: "launcher not verified; reconnect the original launcher" },
};

const GENERATION_CHANGED: DispatchOutcome = {
  kind: "refused",
  failure: { code: "UNKNOWN_SEAT", reason: "launcher generation changed; refresh registration" },
};

function unresolvedOwner(verb: string, heldRealm: string): DispatchOutcome {
  return {
    kind: "refused",
    failure: {
      code: "PRINCIPAL_DENIED",
      reason: "host-only operation needs a verified owner connection; reconnect outside the seat",
      realmRefusal: {
        heldRealm,
        requiredMode: "host",
        target: verb,
        howToGrant: `Run ${verb} from the owner's Root Realm outside the seat.`,
      },
    },
  };
}

function allowsOwner(ctx: ConnectionContext, { verb, args }: DispatchRequest): boolean {
  const { launchControl, extensions } = ctx.features;
  if (launchControl === undefined) {
    return true;
  }
  if (isVerbName(verb)) {
    return VERB_TABLE[verb].access.callers !== "hostOnly" || isOwnerPeer(launchControl, ctx.transport);
  }
  const extension = extensionVerbOf(extensions, verb);
  return (
    extension === undefined ||
    extensionAccessOf(extension, args).callers !== "hostOnly" ||
    isOwnerPeer(launchControl, ctx.transport)
  );
}

function operationOf(ctx: ConnectionContext, verb: string): Operation | undefined {
  if (!isVerbName(verb)) {
    const ext = extensionVerbOf(ctx.features.extensions, verb)?.access;
    if (ext !== undefined && ext.callers !== "hostOnly") {
      return ext.launcher;
    }
    return undefined;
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

function withLaunchMetadata(binding: LauncherBinding, fields: JsonObject): LauncherBinding {
  let updated = binding;
  if (typeof fields.workDir === "string") {
    updated = { ...updated, workDir: fields.workDir };
  }
  if (typeof fields.hostSession === "string") {
    updated = { ...updated, hostSession: fields.hostSession };
  }
  return updated;
}

async function withPlan(
  binding: LauncherBinding,
  plan: { readonly result: JsonValue; readonly fields: JsonObject },
): Promise<LauncherBinding> {
  const { result, fields } = plan;
  if (!isJsonObjectValue(result) || typeof result.token !== "string" || result.seat !== binding.seat) {
    throw new Error("missing registered launch");
  }
  let scope: string | null = null;
  if (typeof result.scope === "string") {
    ({ scope } = result);
  }
  return withLaunchMetadata({ ...binding, tokenDigest: await tokenDigest(result.token), scope }, fields);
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
    const control = ctx.features.launchControl;
    if (control === undefined || ctx.principal === undefined) {
      return undefined;
    }
    return {
      ...registration(seat, ctx.launcherKey, connector),
      lineage: await newLineage(control, ctx.transport, {
        principal: ctx.principal,
        credential: ctx.boundToken,
      }),
    };
  }
  const token = adoptionOf(args)?.token ?? args.token;
  const current = ctx.features.launchControl?.bindings.get(seat);
  if (
    current !== undefined &&
    current.managedSource === undefined &&
    (current.lineage === undefined || current.lineage.boot === ctx.features.launchControl?.boot) &&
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
  if (request.principal.kind === "host" && !allowsOwner(ctx, request)) {
    let heldRealm = "unverified-peer";
    if (ctx.realm?.kind === "scoped") {
      heldRealm = ctx.realm.realmId;
    }
    return unresolvedOwner(verb, heldRealm);
  }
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
    return GENERATION_CHANGED;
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
    bindings.put(await withPlan(next, { result: outcome.result, fields }));
  } else if (!isCurrent(bindings.get(binding.seat), binding)) {
    return GENERATION_CHANGED;
  } else if (next !== binding || operation === "register") {
    bindings.put(withLaunchMetadata(advanceChild(control, binding, next), fields));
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
