import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { isSeatEpisodeId } from "./verb-kill-episode.ts";

const ATTEMPT_LEASE_MAX_RENEWALS = 4096;
const ATTEMPT_EVENT_MAX_BYTES = 16_384;
const ATTEMPT_EVENT_SCHEMA = "seatd.attempts.v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const FIXED_RECORDS = 4; // reservation, end, reset and terminal
const MAX_RECORDS: number = ATTEMPT_LEASE_MAX_RENEWALS + FIXED_RECORDS;
const REASONS = ["released", "expired", "interrupted", "revoked", "replaced", "restart"] as const;
const COVERAGE = ["complete", "interrupted", "lost", "revoked", "unsupported"] as const;
type AttemptLeaseEndReason = (typeof REASONS)[number];
type AttemptEvidenceCoverage = (typeof COVERAGE)[number];

function isAttemptId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function integer(value: unknown, min: number, max: number = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function only(value: JsonObject, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

// The operational schema has its own field names, independent of the RPC vocabulary.
const K = {
  run: "run_id",
  episode: "episode_id",
  epoch: "producer_epoch",
  event: "event_id",
  lease: "lease_id",
  environment: "environment_id",
  expiry: "expires_at_ms",
  ready: "reset_ready",
  reason: "end_reason",
  last: "last_seq",
  leases: "lease_count",
  ends: "ended_count",
} as const;

interface Envelope {
  readonly schema: typeof ATTEMPT_EVENT_SCHEMA;
  readonly [K.run]: string;
  readonly [K.episode]: string;
  readonly [K.epoch]: string;
  readonly [K.event]: string;
  readonly seq: number;
}
interface Lifecycle {
  readonly kind: "reserved" | "renewed" | "ended" | "reset";
  readonly [K.lease]: string;
  readonly generation: `seat_${number}`;
  readonly [K.environment]: string;
  readonly fence: number;
  readonly [K.expiry]: number;
  readonly [K.ready]: boolean;
  readonly [K.reason]: AttemptLeaseEndReason | null;
}
interface Terminal {
  readonly kind: "terminal";
  readonly coverage: AttemptEvidenceCoverage;
  readonly [K.last]: number;
  readonly [K.leases]: 0 | 1;
  readonly [K.ends]: 0 | 1;
}
type AttemptEvidenceRecord = JsonObject & Envelope & (Lifecycle | Terminal);

const COMMON: readonly string[] = ["schema", K.run, K.episode, K.epoch, K.event, "seq", "kind"];
const EVENT: readonly string[] = [
  ...COMMON,
  K.lease,
  "generation",
  K.environment,
  "fence",
  K.expiry,
  K.ready,
  K.reason,
];
const TERMINAL: readonly string[] = [...COMMON, "coverage", K.last, K.leases, K.ends];

function isAttemptEndReason(value: unknown): value is AttemptLeaseEndReason {
  const reasons: readonly unknown[] = REASONS;
  return reasons.includes(value);
}

function validEnd(row: JsonObject): boolean {
  if (row.kind === "ended") {
    return isAttemptEndReason(row.end_reason);
  }
  return row.end_reason === null;
}

function validLifecycle(row: JsonObject): boolean {
  return (
    only(row, EVENT) &&
    (row.kind === "reserved" || row.kind === "renewed" || row.kind === "ended" || row.kind === "reset") &&
    isAttemptId(row.lease_id) &&
    isAttemptId(row.environment_id) &&
    isSeatEpisodeId(row.generation) &&
    integer(row.fence, 1) &&
    integer(row.expires_at_ms, 0) &&
    row.reset_ready === (row.kind === "reserved" || row.kind === "reset") &&
    validEnd(row)
  );
}

function validTerminal(row: JsonObject): boolean {
  const coverage: readonly unknown[] = COVERAGE;
  return (
    only(row, TERMINAL) &&
    row.last_seq === row.seq &&
    coverage.includes(row.coverage) &&
    integer(row.lease_count, 0, 1) &&
    integer(row.ended_count, 0, 1) &&
    (row.coverage !== "complete" || (row.lease_count === 1 && row.ended_count === 1))
  );
}

function validFields(value: JsonObject): boolean {
  if (value.kind === "terminal") {
    return validTerminal(value);
  }
  return validLifecycle(value);
}

function validateAttemptEvidenceRecord(value: JsonValue): value is AttemptEvidenceRecord {
  return (
    isJsonObjectValue(value) &&
    value.schema === ATTEMPT_EVENT_SCHEMA &&
    isAttemptId(value.run_id) &&
    isAttemptId(value.episode_id) &&
    isAttemptId(value.producer_epoch) &&
    isAttemptId(value.event_id) &&
    integer(value.seq, 1) &&
    validFields(value) &&
    new TextEncoder().encode(JSON.stringify(value)).length + 1 <= ATTEMPT_EVENT_MAX_BYTES
  );
}

function matchesLease(previous: Lifecycle, row: Lifecycle): boolean {
  return (
    previous.environment_id === row.environment_id &&
    previous.lease_id === row.lease_id &&
    previous.generation === row.generation &&
    previous.fence === row.fence &&
    (row.kind === "renewed" || row.expires_at_ms === previous.expires_at_ms)
  );
}

function follows(row: Lifecycle, previous: Lifecycle | undefined): boolean {
  if (previous !== undefined && !matchesLease(previous, row)) {
    return false;
  }
  switch (row.kind) {
    case "reserved":
      return previous === undefined;
    case "renewed":
      return previous?.kind === "reserved" || previous?.kind === "renewed";
    case "ended":
      return previous === undefined || previous.kind === "reserved" || previous.kind === "renewed";
    case "reset":
      return previous?.kind === "ended";
    default:
      return false;
  }
}

function validOrder(rows: readonly AttemptEvidenceRecord[]): boolean {
  let previous: Lifecycle | undefined;
  let leases = 0;
  let renewals = 0;
  let ends = 0;
  for (const row of rows) {
    if (row.kind === "terminal") {
      return row.seq === rows.length && row.lease_count === leases && row.ended_count === ends;
    }
    if (!follows(row, previous)) {
      return false;
    }
    leases += Number(row.kind === "reserved");
    ends += Number(row.kind === "ended");
    renewals += Number(row.kind === "renewed");
    if (renewals > ATTEMPT_LEASE_MAX_RENEWALS) {
      return false;
    }
    previous = row;
  }
  return false;
}

/** Validate a sealed stream. Delivery order is not causal order; exact replays count once. */
function validateAttemptEvidenceStream(values: readonly JsonValue[]): boolean {
  const bySequence = new Map<number, AttemptEvidenceRecord>();
  const ids = new Set<string>();
  let first: AttemptEvidenceRecord | undefined;
  for (const row of values) {
    if (!validateAttemptEvidenceRecord(row) || row.seq > MAX_RECORDS) {
      return false;
    }
    first ??= row;
    if (
      row.run_id !== first.run_id ||
      row.episode_id !== first.episode_id ||
      row.producer_epoch !== first.producer_epoch
    ) {
      return false;
    }
    const prior = bySequence.get(row.seq);
    if (prior === undefined) {
      if (ids.has(row.event_id)) {
        return false;
      }
      bySequence.set(row.seq, row);
      ids.add(row.event_id);
    } else if (!Object.keys(row).every((key) => row[key] === prior[key])) {
      return false;
    }
  }
  const ordered = [...bySequence.values()].sort((left, right) => left.seq - right.seq);
  return ordered.every((row, index) => row.seq === index + 1) && validOrder(ordered);
}

export type {
  AttemptEvidenceCoverage,
  AttemptEvidenceRecord,
  AttemptLeaseEndReason,
  Envelope as AttemptEnvelope,
};
export {
  ATTEMPT_EVENT_MAX_BYTES,
  ATTEMPT_EVENT_SCHEMA,
  ATTEMPT_LEASE_MAX_RENEWALS,
  integer,
  isAttemptEndReason,
  isAttemptId,
  K as ATTEMPT_KEYS,
  only,
  validateAttemptEvidenceRecord,
  validateAttemptEvidenceStream,
};
