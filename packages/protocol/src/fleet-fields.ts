import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";

const MAX_SEAT_BYTES = 64;
const INVALID_SEAT = /[:/\p{Cc}\p{Cs}]/u;
const MAX_LABEL_BYTES = 192;
const MAX_DEPENDENCIES = 8;
const KEY = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const CONTROL = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u;
const encoder = new TextEncoder();
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu;
const DIGEST = /^[a-f0-9]{64}$/iu;
const REPORT = /^[a-f0-9]{7,64}$/iu;

interface FleetCheck extends JsonObject {
  readonly commit: string;
  readonly digest: string;
  /** SHA-256 of the program identity. Absent for checks saved before identity was recorded. */
  readonly program?: string;
}

function isCommit(value: JsonValue | undefined): value is string {
  return typeof value === "string" && COMMIT.test(value);
}

function isDigest(value: JsonValue | undefined): value is string {
  return typeof value === "string" && DIGEST.test(value);
}

function isFailedCheck(row: JsonObject): boolean {
  return count(row.exitCode) && row.exitCode > 0 && isCommit(row.commit) && isDigest(row.digest);
}

function isCheck(value: JsonValue | undefined): value is FleetCheck {
  return (
    isJsonObjectValue(value) &&
    only(value, ["commit", "digest", "program"]) &&
    isCommit(value.commit) &&
    isDigest(value.digest) &&
    (value.program === undefined || isDigest(value.program))
  );
}

function matchesFleetArtifact(check: JsonValue | undefined, artifact: JsonValue | undefined): boolean {
  return (
    isCheck(check) &&
    typeof artifact === "string" &&
    REPORT.test(artifact) &&
    check.commit.toLowerCase().startsWith(artifact.toLowerCase())
  );
}

function fleetCheckVerifier(check: FleetCheck): string {
  return `git:${check.commit} exit:0 sha256:${check.digest}`;
}

function key(value: JsonValue | undefined): value is string {
  return typeof value === "string" && KEY.test(value);
}

// Seat references include stable seat_<n> IDs. Unlike short labels, a name can
// consist of whitespace or contain Unicode line separators (kernel/seat-name.ts).
function seatReference(value: JsonValue | undefined): value is string {
  return (
    typeof value === "string" &&
    value !== "" &&
    value !== "." &&
    value !== ".." &&
    !INVALID_SEAT.test(value) &&
    encoder.encode(value).length <= MAX_SEAT_BYTES
  );
}

function label(value: JsonValue | undefined): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !CONTROL.test(value) &&
    encoder.encode(value).length <= MAX_LABEL_BYTES
  );
}

function count(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function cost(value: JsonValue | undefined): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validUsage(row: JsonObject): boolean {
  return (
    (row.costUsd === undefined || cost(row.costUsd)) &&
    (row.meteredMs === undefined || cost(row.meteredMs)) &&
    (row.contextTokens === undefined || count(row.contextTokens)) &&
    (row.provenances === undefined || (Array.isArray(row.provenances) && row.provenances.every(label)))
  );
}
function only(row: JsonObject, fields: readonly string[]): boolean {
  return Object.keys(row).every((name) => fields.includes(name));
}

function rows<T extends JsonValue>(
  value: JsonValue | undefined,
  isRow: (entry: JsonValue) => entry is T,
): value is readonly T[] {
  if (!Array.isArray(value)) {
    return false;
  }
  for (const entry of value) {
    if (!isRow(entry)) {
      return false;
    }
  }
  return true;
}

function dependencies(value: JsonValue | undefined, id: JsonValue | undefined): boolean {
  if (!(rows(value, key) && key(id)) || value.length > MAX_DEPENDENCIES) {
    return false;
  }
  const ids = new Set(value);
  return ids.size === value.length && !ids.has(id);
}

function assignment(row: JsonObject): boolean {
  return (
    key(row.id) &&
    seatReference(row.seat) &&
    label(row.goal) &&
    label(row.criteria) &&
    (row.parent === undefined || (key(row.parent) && row.parent !== row.id)) &&
    (row.dependsOn === undefined || dependencies(row.dependsOn, row.id)) &&
    (row.budgetTokens === undefined || (count(row.budgetTokens) && row.budgetTokens > 0))
  );
}

const KINDS = ["observed", "changed", "closed", "ended"] as const;
const KIND_NAMES: readonly string[] = KINDS;

interface FleetIntervention extends JsonObject {
  readonly id: string;
  readonly seat: string;
  readonly at: number;
  readonly questions: number;
  readonly approvals: number;
  readonly kind: (typeof KINDS)[number];
}
function intervention(row: JsonValue): row is FleetIntervention {
  return (
    isJsonObjectValue(row) &&
    seatReference(row.id) &&
    seatReference(row.seat) &&
    count(row.at) &&
    count(row.questions) &&
    count(row.approvals) &&
    typeof row.kind === "string" &&
    KIND_NAMES.includes(row.kind)
  );
}

export type { FleetCheck, FleetIntervention };
export {
  assignment,
  cost,
  count,
  dependencies,
  fleetCheckVerifier,
  intervention,
  isCheck,
  isCommit,
  isDigest,
  isFailedCheck,
  key,
  label,
  matchesFleetArtifact,
  only,
  rows,
  seatReference,
  validUsage,
};
