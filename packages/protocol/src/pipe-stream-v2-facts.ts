import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { AdapterFact, Fields } from "./pipe-interfaces.types.ts";
import { isCoreFact } from "./pipe-interfaces-core.ts";
import type { PipeFactFrameBody, PipeStreamV2Frame } from "./pipe-stream-v2.types.ts";

/*
 * An adapter's fact as the body of a stream frame, and back.
 */

/** A string kept from a fact that is too large for one line. */
const CLIPPED_CHARS = 65_536;

function jsonValueOf(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((fieldValue) => jsonValueOf(fieldValue));
  }
  if (typeof value === "object" && value !== null) {
    const entries: [string, JsonValue][] = [];
    for (const [key, fieldValue] of Object.entries(value)) {
      if (fieldValue !== undefined) {
        entries.push([key, jsonValueOf(fieldValue)]);
      }
    }
    return Object.fromEntries(entries);
  }
  return null;
}

function jsonObjectOf(fields: Fields): JsonObject {
  const entries: [string, JsonValue][] = [];
  for (const [key, fieldValue] of Object.entries(fields)) {
    if (fieldValue !== undefined) {
      entries.push([key, jsonValueOf(fieldValue)]);
    }
  }
  return Object.fromEntries(entries);
}

function lifecycleOf(fact: AdapterFact): Pick<PipeFactFrameBody, "entityKind" | "entity" | "status"> {
  if (!isCoreFact(fact)) {
    return {};
  }
  switch (fact.name) {
    case "turnOpened":
      return { entityKind: "turn", entity: fact.payload.turn, status: "opened" };
    case "turnEnded":
      return { entityKind: "turn", entity: fact.payload.turn, status: fact.payload.status };
    case "promptOpened":
      return { entityKind: "prompt", entity: fact.payload.prompt, status: "opened" };
    case "promptSettled":
      return { entityKind: "prompt", entity: fact.payload.prompt, status: fact.payload.outcome };
    case "taskStarted":
      return { entityKind: "task", entity: fact.payload.task, status: "started" };
    case "taskEnded":
      return { entityKind: "task", entity: fact.payload.task, status: fact.payload.status };
    default:
      return {};
  }
}

/** Converts an `AdapterFact` into a lossless `PipeFactFrameBody` for journal persistence. */
function factBodyFromAdapterFact(fact: AdapterFact, catalogRev = 1): PipeFactFrameBody {
  return {
    kind: "fact",
    catalogRev,
    generation: fact.generation,
    ...lifecycleOf(fact),
    factId: fact.id,
    revision: fact.revision,
    fact: fact.name,
    evidence: fact.evidence,
    ...(fact.parents.length > 0 && { parents: [...fact.parents] }),
    payload: jsonObjectOf(fact.payload),
  };
}

function clippedValue(value: JsonValue): JsonValue {
  if (typeof value === "string") {
    return value.slice(0, CLIPPED_CHARS);
  }
  if (Array.isArray(value)) {
    return value.map(clippedValue);
  }
  if (isJsonObjectValue(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, clippedValue(entry)]));
  }
  return value;
}

/** A fact too large for one line keeps its identity and the start of each long string, and says it was clipped. */
function clippedFactBody(body: PipeFactFrameBody): PipeFactFrameBody {
  const payload = Object.entries(body.payload).map(([key, entry]): [string, JsonValue] => [
    key,
    clippedValue(entry),
  ]);
  return { ...body, payload: { ...Object.fromEntries(payload), isClipped: true } };
}

/** Reconstructs the exact `AdapterFact` from a journaled `fact` frame. */
function adapterFactFromFrame(frame: Extract<PipeStreamV2Frame, { readonly kind: "fact" }>): AdapterFact {
  return {
    id: frame.factId ?? `seq:${frame.seq}`,
    generation: frame.generation,
    revision: frame.revision ?? String(frame.catalogRev),
    parents: frame.parents ?? [],
    evidence: frame.evidence,
    name: frame.fact,
    payload: frame.payload,
  };
}

export { adapterFactFromFrame, clippedFactBody, factBodyFromAdapterFact };
