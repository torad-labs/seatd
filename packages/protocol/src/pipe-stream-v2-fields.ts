import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type {
  PipeCatalogFrameBody,
  PipeEntityKind,
  PipeFactEvidence,
  PipeGapReason,
  PipeGapStream,
  PipeOutcomeStatus,
  PipeOutputFrameBody,
  PipeProcessCoverage,
  PipeProcessEventKind,
  PipeProcessFrameBody,
  PipeProcessUse,
  PipeStreamV2Descriptor,
} from "./pipe-stream-v2.types.ts";

/** Maximum raw bytes carried by one output frame. Base64 expansion stays well inside 64 KiB. */
const MAX_PIPE_V2_OUTPUT_BYTES = 16_384;
const MAX_BASE64_CHARS = 21_848;
const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/u;
const PROCESS_USE_KEYS = 3;

function isWhole(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositive(value: JsonValue | undefined): value is number {
  return isWhole(value) && value > 0;
}

function isNonEmptyString(value: JsonValue | undefined): value is string {
  return typeof value === "string" && value.length > 0;
}

function isDescriptor(value: JsonValue | undefined): value is PipeStreamV2Descriptor {
  return value === "stdout" || value === "stderr";
}

function isProcessEvent(value: JsonValue | undefined): value is PipeProcessEventKind {
  return value === "started" || value === "exited" || value === "snapshot";
}

function isProcessCoverage(value: JsonValue | undefined): value is PipeProcessCoverage {
  return value === "complete" || value === "events" || value === "sampled" || value === "partial";
}

function isFactEvidence(value: JsonValue | undefined): value is PipeFactEvidence {
  return (
    value === "protocol" ||
    value === "transcript" ||
    value === "process" ||
    value === "inferred" ||
    value === "read"
  );
}

function isEntityKind(value: JsonValue | undefined): value is PipeEntityKind {
  return (
    value === "turn" ||
    value === "prompt" ||
    value === "task" ||
    value === "process" ||
    value === "input" ||
    value === "session"
  );
}

function isOutcomeStatus(value: JsonValue | undefined): value is PipeOutcomeStatus {
  return (
    value === "accepted" ||
    value === "entered" ||
    value === "applied" ||
    value === "completed" ||
    value === "refused" ||
    value === "failed" ||
    value === "uncertain"
  );
}

function isGapReason(value: JsonValue | undefined): value is PipeGapReason {
  return (
    value === "torn-tail" ||
    value === "stream-incomplete" ||
    value === "drain-timeout" ||
    value === "post-exit-limit" ||
    value === "append-failed" ||
    value === "dropped" ||
    value === "unreadable" ||
    value === "adapter-stopped"
  );
}

function isGapStream(value: JsonValue | undefined): value is PipeGapStream {
  return (
    value === "stdout" ||
    value === "stderr" ||
    value === "stdin" ||
    value === "journal" ||
    value === "process"
  );
}

function isValidBase64(value: JsonValue | undefined): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_BASE64_CHARS &&
    BASE64_PATTERN.test(value)
  );
}

function parseStringList(value: JsonValue | undefined): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const result: string[] = [];
  for (const element of value) {
    if (!isNonEmptyString(element)) {
      return undefined;
    }
    result.push(element);
  }
  return result;
}

function parseSchemaMap(value: JsonValue | undefined): Readonly<Record<string, JsonObject>> | undefined {
  if (!isJsonObjectValue(value)) {
    return undefined;
  }
  const result: Record<string, JsonObject> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key.length === 0 || !isJsonObjectValue(entry)) {
      return undefined;
    }
    result[key] = entry;
  }
  return result;
}

function parseProcessUse(value: JsonValue | undefined): PipeProcessUse | undefined {
  if (!isJsonObjectValue(value) || Object.keys(value).length !== PROCESS_USE_KEYS) {
    return undefined;
  }
  const { memoryBytes, cpuUserUsec, cpuSystemUsec } = value;
  if (isWhole(memoryBytes) && isWhole(cpuUserUsec) && isWhole(cpuSystemUsec)) {
    return { memoryBytes, cpuUserUsec, cpuSystemUsec };
  }
  return undefined;
}

function parseOutputBody(fields: JsonObject, child: number): PipeOutputFrameBody | undefined {
  if (!(isPositive(child) && isDescriptor(fields.descriptor))) {
    return undefined;
  }
  const { descriptor, text, base64, partial } = fields;
  if (partial !== undefined && partial !== true) {
    return undefined;
  }
  const hasText = isNonEmptyString(text);
  const hasBase64 = isValidBase64(base64);
  const hasBadText = text !== undefined && !hasText;
  const hasBadBase64 = base64 !== undefined && !hasBase64;
  if (hasText === hasBase64 || hasBadText || hasBadBase64) {
    return undefined;
  }
  if (hasText) {
    return { kind: "output", descriptor, text, ...(partial === true && { partial: true }) };
  }
  if (hasBase64) {
    return { kind: "output", descriptor, base64, ...(partial === true && { partial: true }) };
  }
  return undefined;
}

function parseExitFields(
  fields: JsonObject,
): { readonly code?: number | null; readonly signal?: string | null } | undefined {
  const { code, signal } = fields;
  if (code === undefined && signal === undefined) {
    return {};
  }
  const isInvalidCode = code !== undefined && code !== null && !isWhole(code);
  const isInvalidSignal = signal !== undefined && signal !== null && !isNonEmptyString(signal);
  if (isInvalidCode || isInvalidSignal) {
    return undefined;
  }
  if (typeof code === "number" && typeof signal === "string") {
    return undefined;
  }
  return {
    ...(code !== undefined && { code }),
    ...(signal !== undefined && { signal }),
  };
}

function parseOptionalProcessUse(
  use: JsonValue | undefined,
): { readonly ok: true; readonly value: PipeProcessUse | undefined } | { readonly ok: false } {
  if (use === undefined) {
    return { ok: true, value: undefined };
  }
  const parsed = parseProcessUse(use);
  if (parsed === undefined) {
    return { ok: false };
  }
  return { ok: true, value: parsed };
}

function parseProcessBody(fields: JsonObject, child: number): PipeProcessFrameBody | undefined {
  const { event, pid, parentPid, command, cwd, coverage, use } = fields;
  const isValidHeader =
    isPositive(child) &&
    isProcessEvent(event) &&
    isPositive(pid) &&
    (parentPid === null || isPositive(parentPid)) &&
    typeof command === "string" &&
    isProcessCoverage(coverage) &&
    (cwd === undefined || typeof cwd === "string");
  if (!isValidHeader) {
    return undefined;
  }
  const parsedUse = parseOptionalProcessUse(use);
  const exitFields = parseExitFields(fields);
  const hasExitOnNonExit = event !== "exited" && (fields.code !== undefined || fields.signal !== undefined);
  if (!parsedUse.ok || exitFields === undefined || hasExitOnNonExit) {
    return undefined;
  }
  return {
    kind: "process",
    event,
    pid,
    parentPid,
    command,
    ...(cwd !== undefined && { cwd }),
    coverage,
    ...exitFields,
    ...(parsedUse.value !== undefined && { use: parsedUse.value }),
  };
}

function parseCatalogBody(fields: JsonObject): PipeCatalogFrameBody | undefined {
  const { catalogRev, adapter, revision, facts, actions, interfaces, evidenceKinds } = fields;
  const parsedFacts = parseSchemaMap(facts);
  const parsedActions = parseSchemaMap(actions);
  const parsedInterfaces = parseStringList(interfaces);
  const hasMissingSchema =
    parsedFacts === undefined || parsedActions === undefined || parsedInterfaces === undefined;
  if (!(isPositive(catalogRev) && isNonEmptyString(adapter)) || hasMissingSchema) {
    return undefined;
  }
  if (revision !== undefined && !isNonEmptyString(revision)) {
    return undefined;
  }
  let kinds: readonly PipeFactEvidence[] | undefined;
  if (evidenceKinds !== undefined) {
    kinds = parseStringList(evidenceKinds)?.filter(isFactEvidence);
    if (kinds === undefined) {
      return undefined;
    }
  }
  return {
    kind: "catalog",
    catalogRev,
    adapter,
    ...(revision !== undefined && { revision }),
    facts: parsedFacts,
    actions: parsedActions,
    interfaces: parsedInterfaces,
    ...(kinds !== undefined && { evidenceKinds: kinds }),
  };
}

export {
  isEntityKind,
  isFactEvidence,
  isGapReason,
  isGapStream,
  isNonEmptyString,
  isOutcomeStatus,
  isPositive,
  isWhole,
  MAX_PIPE_V2_OUTPUT_BYTES,
  parseCatalogBody,
  parseOutputBody,
  parseProcessBody,
  parseStringList,
};
