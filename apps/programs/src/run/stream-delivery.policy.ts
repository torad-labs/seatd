import type { KeyedScopeSpec, StreamCapability } from "@seatd/program/capabilities";
import { type Fields, isStateValue, type StateValue } from "@seatd/program/expr";
import type { Shape } from "@seatd/program/field-schema";
import type { ProgramPlan } from "@seatd/program/reactions";
import { isKeyActiveOrQueued } from "./keyed.policy.ts";
import { missingPorts } from "./keyed-coverage.policy.ts";
import type { Cut, Input } from "./reactions.types.ts";
import type { StreamObservation } from "./stream-observer.types.ts";

type StreamEventObservation = Extract<StreamObservation, { readonly kind: "event" }>;

function isPreStartFrontier(cut: Cut): boolean {
  return cut.phase === "waiting" && cut.frontier !== undefined && missingPorts(cut.frontier).length > 0;
}

function hasExpiredWait(cut: Cut, at: number): boolean {
  if (at >= cut.deadline) {
    return true;
  }
  if (cut.timer?.status === "pending" && at >= cut.timer.deadline) {
    return true;
  }
  return Object.values(cut.awakeables ?? {}).some(
    (entry) => entry.status === "pending" && at >= entry.deadline,
  );
}

function isQuiescentForStreamDelivery(cut: Cut, at: number): boolean {
  return cut.phase === "waiting" && !isPreStartFrontier(cut) && !hasExpiredWait(cut, at);
}

function streamOf(plan: ProgramPlan, obs: StreamObservation): StreamCapability {
  for (const entry of plan.caps ?? []) {
    if (
      entry.kind === "daemon-stream" &&
      entry.id === obs.capId &&
      entry.source === obs.source &&
      (obs.kind !== "event" || entry.events.includes(obs.eventKind))
    ) {
      return entry;
    }
  }
  throw new Error("Observation outside the declared stream");
}

function streamEventIdOf(obs: StreamEventObservation): string {
  if (obs.watch !== undefined && obs.source !== "timer") {
    return `stream:${obs.capId}:${obs.watch}:${obs.cursor}`;
  }
  return `stream:${obs.capId}:${obs.cursor}`;
}

function resolveKeyedScopeForStream(
  plan: ProgramPlan,
  stream: StreamCapability,
  options: { readonly eventKind: string },
): KeyedScopeSpec | undefined {
  const keyedScopes = (plan.scopes ?? []).filter((entry) => entry.kind === "keyed");
  if (stream.scope !== undefined) {
    return keyedScopes.find((entry) => entry.id === stream.scope && entry.events.includes(options.eventKind));
  }
  return keyedScopes.find((entry) => entry.events.includes(options.eventKind));
}

function stringKeyOf(candidate: unknown): string | undefined {
  if (typeof candidate === "string" && candidate.length > 0 && !candidate.includes("\0")) {
    return candidate;
  }
  if (typeof candidate === "number" && Number.isFinite(candidate)) {
    return String(candidate);
  }
  if (typeof candidate === "boolean") {
    return String(candidate);
  }
  return undefined;
}

function extractStreamKey(
  stream: StreamCapability,
  scopeSpec: KeyedScopeSpec,
  options: { readonly obs: StreamEventObservation },
): string {
  const { obs } = options;
  const fieldName = stream.keyField ?? scopeSpec.keyField;
  const direct = stringKeyOf(obs.payload[fieldName]);
  if (direct !== undefined) {
    return direct;
  }
  const explicitKey = stringKeyOf(obs.payload.key);
  if (explicitKey !== undefined) {
    return explicitKey;
  }
  return `${stream.id}:${obs.cursor}`;
}

function contractShapeForEvent(plan: ProgramPlan, eventKind: string): Shape | undefined {
  const { contract } = plan.objective;
  if (contract === undefined) {
    return undefined;
  }
  const direct = contract.emits?.[eventKind] ?? contract.awakeables?.[eventKind];
  if (direct !== undefined) {
    return direct;
  }
  for (const effect of Object.values(contract.effects)) {
    const outcomeShape = effect.outcomes[eventKind];
    if (outcomeShape !== undefined) {
      return outcomeShape;
    }
  }
  return undefined;
}

function toFields(raw: Readonly<Record<string, unknown>>): Fields {
  const fields: Record<string, StateValue> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (isStateValue(entry)) {
      fields[key] = entry;
    }
  }
  return fields;
}

function projectStreamPayload(
  plan: ProgramPlan,
  obs: StreamEventObservation,
  options?: { readonly scopeSpec?: KeyedScopeSpec; readonly key?: string },
): Fields {
  const shape = contractShapeForEvent(plan, obs.eventKind);
  if (shape === undefined) {
    return toFields(obs.payload);
  }
  const projected: Record<string, StateValue> = {};
  for (const [field, fieldSchema] of Object.entries(shape)) {
    const rawValue = obs.payload[field];
    if (rawValue !== undefined && isStateValue(rawValue)) {
      projected[field] = rawValue;
    } else if (
      options?.scopeSpec !== undefined &&
      options.key !== undefined &&
      field === options.scopeSpec.keyField &&
      fieldSchema === "string"
    ) {
      projected[field] = options.key;
    } else if (field === "event" && fieldSchema === "string") {
      projected[field] = obs.eventKind;
    } else if (typeof fieldSchema !== "string" && fieldSchema.kind === "nullable") {
      projected[field] = null;
    }
  }
  return projected;
}

/** Whether the program declares anywhere a started run could take this event: a keyed scope or an awakeable port. */
function isMidRunDeliverable(plan: ProgramPlan, obs: StreamEventObservation): boolean {
  const { eventKind } = obs;
  return (
    resolveKeyedScopeForStream(plan, streamOf(plan, obs), { eventKind }) !== undefined ||
    plan.objective.contract?.awakeables?.[eventKind] !== undefined
  );
}

/**
 * The input that delivers `obs` to a waiting run. `undefined`: no awakeable for it is armed yet, so it stays queued.
 * `"refused"`: the same key is already active in a `reject-duplicate` scope.
 */
function resolveMidRunStreamInput(
  plan: ProgramPlan,
  cut: Cut,
  options: {
    readonly obs: StreamEventObservation;
    readonly at: number;
    isStale?(input: Input): boolean;
  },
): Input | "refused" | undefined {
  const { obs, at } = options;
  const stream = streamOf(plan, obs);
  const scopeSpec = resolveKeyedScopeForStream(plan, stream, { eventKind: obs.eventKind });
  if (scopeSpec !== undefined) {
    const key = extractStreamKey(stream, scopeSpec, { obs });
    const input: Input = {
      kind: "keyed",
      eventId: streamEventIdOf(obs),
      scope: scopeSpec.id,
      key,
      event: obs.eventKind,
      payload: projectStreamPayload(plan, obs, { scopeSpec, key }),
    };
    if (
      scopeSpec.policy === "reject-duplicate" &&
      (isKeyActiveOrQueued(cut, scopeSpec.id, key) || options.isStale?.(input) === true)
    ) {
      return "refused";
    }
    return input;
  }
  const armed = Object.values(cut.awakeables ?? {}).find(
    (entry) =>
      entry.status === "pending" &&
      entry.submission === undefined &&
      entry.port === obs.eventKind &&
      at < entry.deadline,
  );
  return armed && { kind: "awake", token: armed.token, payload: projectStreamPayload(plan, obs) };
}

export {
  hasExpiredWait,
  isMidRunDeliverable,
  isPreStartFrontier,
  isQuiescentForStreamDelivery,
  resolveMidRunStreamInput,
  streamOf,
};
