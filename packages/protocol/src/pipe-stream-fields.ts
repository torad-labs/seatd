import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { EvidenceKind } from "./pipe-interfaces.types.ts";
import { isEvidenceKind } from "./pipe-interfaces-catalog.ts";
import type {
  PipeCatalogFrameBody,
  PipeEntityKind,
  PipeGapReason,
  PipeGapStream,
  PipeOutcomeStatus,
  PipeOutputFrameBody,
  PipeProcessCoverage,
  PipeProcessEventKind,
  PipeProcessFrameBody,
  PipeProcessTerminal,
  PipeProcessUse,
  PipeProcessWindow,
  PipeStreamV2Descriptor,
} from "./pipe-stream.types.ts";

/** Maximum raw bytes carried by one output frame. Base64 expansion stays well inside 64 KiB. */
const MAX_PIPE_V2_OUTPUT_BYTES = 16_384;
const MAX_BASE64_CHARS = 21_848;
// A padded group has four (==) or two (=) unused low bits. Only these final characters leave them zero.
const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/u;
const PROCESS_USE_KEYS = 3;
/** A terminal's fields, and a window's. */
const PLACE_KEYS = 2;

function isWhole(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositive(value: unknown): value is number {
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

function isBase64(value: JsonValue | undefined, maxChars: number): value is string {
  return isNonEmptyString(value) && value.length <= maxChars && BASE64_PATTERN.test(value);
}

function isNonEmptyStringList(value: JsonValue | undefined): value is readonly string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function parseStringList(value: JsonValue | undefined): readonly string[] | undefined {
  if (!isNonEmptyStringList(value)) {
    return undefined;
  }
  return value;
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
  if (base64 === undefined && isNonEmptyString(text)) {
    return { kind: "output", descriptor, text, ...(partial === true && { partial: true }) };
  }
  if (text === undefined && isBase64(base64, MAX_BASE64_CHARS)) {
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

/** A terminal's size in cells; undefined for anything else, which a frame that names a terminal may not carry. */
function parseProcessTerminal(value: JsonValue | undefined): PipeProcessTerminal | undefined {
  if (!isJsonObjectValue(value) || Object.keys(value).length !== PLACE_KEYS) {
    return undefined;
  }
  const { cols, rows } = value;
  if (isPositive(cols) && isPositive(rows)) {
    return { cols, rows };
  }
  return undefined;
}

function parseProcessWindow(value: JsonValue | undefined): PipeProcessWindow | undefined {
  if (!isJsonObjectValue(value) || Object.keys(value).length !== PLACE_KEYS) {
    return undefined;
  }
  const { fps, hasAccessibility } = value;
  if (isPositive(fps) && typeof hasAccessibility === "boolean") {
    return { fps, hasAccessibility };
  }
  return undefined;
}

type ProcessPlace = Pick<PipeProcessFrameBody, "terminal" | "window">;
/** What a program was started on besides pipes; undefined when a frame says it in a way no frame may. */
function parseProcessPlace(fields: JsonObject): ProcessPlace | undefined {
  const parsedTerminal = parseProcessTerminal(fields.terminal);
  const parsedWindow = parseProcessWindow(fields.window);
  const hasBadTerminal = fields.terminal !== undefined && parsedTerminal === undefined;
  if (hasBadTerminal || (fields.window !== undefined && parsedWindow === undefined)) {
    return undefined;
  }
  return {
    ...(parsedTerminal !== undefined && { terminal: parsedTerminal }),
    ...(parsedWindow !== undefined && { window: parsedWindow }),
  };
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
  const parsedUse = parseProcessUse(use);
  const hasBadUse = use !== undefined && parsedUse === undefined;
  const place = parseProcessPlace(fields);
  const exitFields = parseExitFields(fields);
  const hasExitOnNonExit = event !== "exited" && (fields.code !== undefined || fields.signal !== undefined);
  if (hasBadUse || place === undefined || exitFields === undefined || hasExitOnNonExit) {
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
    ...place,
    ...exitFields,
    ...(parsedUse !== undefined && { use: parsedUse }),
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
  let kinds: readonly EvidenceKind[] | undefined;
  if (evidenceKinds !== undefined) {
    kinds = parseStringList(evidenceKinds)?.filter(isEvidenceKind);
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
  isBase64,
  isEntityKind,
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
