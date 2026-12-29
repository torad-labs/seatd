import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject } from "./json-value.types.ts";
import { isEvidenceKind } from "./pipe-interfaces-catalog.ts";
import type {
  PipeActionFrameBody,
  PipeClosedFrameBody,
  PipeFactFrameBody,
  PipeGapFrameBody,
  PipeOutcomeFrameBody,
  PipeStreamV2Body,
  PipeStreamV2Frame,
} from "./pipe-stream.types.ts";
import {
  isEntityKind,
  isGapReason,
  isGapStream,
  isNonEmptyString,
  isOutcomeStatus,
  isPositive,
  isWhole,
  parseCatalogBody,
  parseOutputBody,
  parseProcessBody,
  parseStringList,
} from "./pipe-stream-fields.ts";

const SOURCE_PATTERN = /^[A-Za-z0-9._:@/-]{1,128}$/u;
const ENVELOPE_KEYS = 5;

function parseOptionalFactStrings(fields: JsonObject): {
  readonly isValid: boolean;
  readonly factId?: string;
  readonly revision?: string;
  readonly entity?: string;
  readonly status?: string;
} {
  const { factId, revision, entity, status } = fields;
  const isInvalid =
    (factId !== undefined && !isNonEmptyString(factId)) ||
    (revision !== undefined && !isNonEmptyString(revision)) ||
    (entity !== undefined && !isNonEmptyString(entity)) ||
    (status !== undefined && !isNonEmptyString(status));
  if (isInvalid) {
    return { isValid: false };
  }
  return {
    isValid: true,
    ...(factId !== undefined && { factId }),
    ...(revision !== undefined && { revision }),
    ...(entity !== undefined && { entity }),
    ...(status !== undefined && { status }),
  };
}

function parseFactBody(fields: JsonObject): PipeFactFrameBody | undefined {
  const { catalogRev, generation, fact, evidence, entityKind, parents, payload } = fields;
  const isValidHeader =
    isPositive(catalogRev) &&
    isWhole(generation) &&
    isNonEmptyString(fact) &&
    isEvidenceKind(evidence) &&
    isJsonObjectValue(payload);
  const strings = parseOptionalFactStrings(fields);
  if (!(isValidHeader && strings.isValid)) {
    return undefined;
  }
  if (entityKind !== undefined && !isEntityKind(entityKind)) {
    return undefined;
  }
  let parsedParents: readonly string[] | undefined;
  if (parents !== undefined) {
    parsedParents = parseStringList(parents);
    if (parsedParents === undefined) {
      return undefined;
    }
  }
  return {
    kind: "fact",
    catalogRev,
    generation,
    ...(strings.factId !== undefined && { factId: strings.factId }),
    ...(strings.revision !== undefined && { revision: strings.revision }),
    fact,
    evidence,
    ...(strings.entity !== undefined && { entity: strings.entity }),
    ...(entityKind !== undefined && { entityKind }),
    ...(strings.status !== undefined && { status: strings.status }),
    ...(parsedParents !== undefined && { parents: parsedParents }),
    payload,
  };
}

function parseActionBody(fields: JsonObject): PipeActionFrameBody | undefined {
  const { catalogRev, generation, actionId, action, sender, entity, args } = fields;
  const isValidAction =
    isPositive(catalogRev) &&
    isWhole(generation) &&
    isNonEmptyString(actionId) &&
    isNonEmptyString(action) &&
    isNonEmptyString(sender) &&
    isJsonObjectValue(args);
  if (!isValidAction) {
    return undefined;
  }
  if (entity !== undefined && !isNonEmptyString(entity)) {
    return undefined;
  }
  return {
    kind: "action",
    catalogRev,
    generation,
    actionId,
    action,
    sender,
    ...(entity !== undefined && { entity }),
    args,
  };
}

function parseOutcomeBody(fields: JsonObject): PipeOutcomeFrameBody | undefined {
  const { catalogRev, generation, actionId, status, reason, payload } = fields;
  const isValidOutcome =
    isPositive(catalogRev) && isWhole(generation) && isNonEmptyString(actionId) && isOutcomeStatus(status);
  if (!isValidOutcome) {
    return undefined;
  }
  if (reason !== undefined && typeof reason !== "string") {
    return undefined;
  }
  if (payload !== undefined && !isJsonObjectValue(payload)) {
    return undefined;
  }
  return {
    kind: "outcome",
    catalogRev,
    generation,
    actionId,
    status,
    ...(reason !== undefined && { reason }),
    ...(payload !== undefined && { payload }),
  };
}

function parseGapBody(fields: JsonObject): PipeGapFrameBody | undefined {
  const { reason, stream, detail, lostBytes } = fields;
  if (!isGapReason(reason)) {
    return undefined;
  }
  if (stream !== undefined && !isGapStream(stream)) {
    return undefined;
  }
  if (detail !== undefined && typeof detail !== "string") {
    return undefined;
  }
  if (lostBytes !== undefined && !isWhole(lostBytes)) {
    return undefined;
  }
  return {
    kind: "gap",
    reason,
    ...(stream !== undefined && { stream }),
    ...(detail !== undefined && { detail }),
    ...(lostBytes !== undefined && { lostBytes }),
  };
}

function parseClosedBody(fields: JsonObject): PipeClosedFrameBody | undefined {
  const { code, sealed } = fields;
  if (isWhole(code) && typeof sealed === "boolean") {
    return { kind: "closed", code, isSealed: sealed };
  }
  return undefined;
}

function parseBody(fields: JsonObject, child: number): PipeStreamV2Body | undefined {
  switch (fields.kind) {
    case "output":
      return parseOutputBody(fields, child);
    case "process":
      return parseProcessBody(fields, child);
    case "catalog":
      return parseCatalogBody(fields);
    case "fact":
      return parseFactBody(fields);
    case "action":
      return parseActionBody(fields);
    case "outcome":
      return parseOutcomeBody(fields);
    case "gap":
      return parseGapBody(fields);
    case "closed":
      return parseClosedBody(fields);
    default:
      return undefined;
  }
}

/** Validates a wire JSON object into a typed v2 frame, rejecting unknown fields. */
function frameFromWireObject(fields: JsonObject): PipeStreamV2Frame | undefined {
  const { v, source, child, seq, at } = fields;
  if (
    v !== 2 ||
    typeof source !== "string" ||
    !SOURCE_PATTERN.test(source) ||
    !isWhole(child) ||
    !isPositive(seq) ||
    !isWhole(at)
  ) {
    return undefined;
  }
  const body = parseBody(fields, child);
  if (body === undefined) {
    return undefined;
  }
  const expectedKeys = ENVELOPE_KEYS + Object.keys(body).length;
  if (Object.keys(fields).length !== expectedKeys) {
    return undefined;
  }
  return { v, source, child, seq, at, ...body };
}

/** Converts a typed v2 frame to its canonical wire JSON object (mapping `isSealed` -> `sealed`). */
function wireObjectFromFrame(frame: PipeStreamV2Frame): JsonObject | undefined {
  const base: JsonObject = {
    v: frame.v,
    source: frame.source,
    child: frame.child,
    seq: frame.seq,
    at: frame.at,
  };
  let wire: JsonObject;
  if (frame.kind === "closed") {
    wire = { ...base, kind: "closed", code: frame.code, sealed: frame.isSealed };
  } else {
    const entries = Object.entries(frame).filter(([, entry]) => entry !== undefined);
    wire = Object.fromEntries(entries);
  }
  const validated = frameFromWireObject(wire);
  if (validated === undefined) {
    return undefined;
  }
  return wire;
}

export { frameFromWireObject, wireObjectFromFrame };
