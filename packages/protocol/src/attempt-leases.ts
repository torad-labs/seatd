import {
  integer,
  isAttemptEndReason,
  isAttemptId,
  validateAttemptEvidenceRecord,
} from "./attempt-evidence.ts";
import { isJsonObjectValue } from "./field-readers.ts";
import { only } from "./fleet-fields.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { isSeatEpisodeId } from "./seat-episode-id.ts";

const ATTEMPT_LEASES_CAPABILITY = "attempt-leases-v1";
const ATTEMPT_LEASES_VERB = "attemptLeases";
const ATTEMPT_LEASE_MIN_TTL_MS = 1;
const ATTEMPT_LEASE_MAX_TTL_MS = 300_000;
const MAX_PAGE = 256;

interface Binding {
  readonly environmentId: string;
  readonly leaseId: string;
  readonly generation: `seat_${number}`;
  readonly fence: number;
}

type AttemptLeaseRequest =
  | {
      readonly action: "reserve";
      readonly seat: string;
      readonly runId: string;
      readonly episodeId: string;
      readonly environmentId: string;
      readonly ttlMs: number;
    }
  | (Binding & { readonly action: "renew"; readonly ttlMs: number; readonly requestId?: string })
  | (Binding & { readonly action: "release" | "revoke" | "reset" })
  | { readonly action: "close" | "withdraw"; readonly episodeId: string }
  | { readonly action: "inspect"; readonly environmentId?: string; readonly episodeId?: string }
  | {
      readonly action: "events";
      readonly episodeId?: string;
      readonly afterSeq?: number;
      readonly cursor?: number;
      readonly limit?: number;
      readonly timeoutMs?: number;
    };

function validBinding(value: JsonObject): value is JsonObject & Binding {
  return (
    isAttemptId(value.environmentId) &&
    isAttemptId(value.leaseId) &&
    isSeatEpisodeId(value.generation) &&
    integer(value.fence, 1)
  );
}

const BINDING: readonly string[] = ["action", "environmentId", "leaseId", "generation", "fence"];

function validEvents(args: JsonObject): boolean {
  return (
    only(args, ["action", "episodeId", "afterSeq", "cursor", "limit", "timeoutMs"]) &&
    (args.episodeId === undefined || isAttemptId(args.episodeId)) &&
    (args.afterSeq === undefined || (isAttemptId(args.episodeId) && integer(args.afterSeq, 0))) &&
    (args.cursor === undefined || (args.afterSeq === undefined && integer(args.cursor, 0))) &&
    (args.limit === undefined || integer(args.limit, 1, MAX_PAGE)) &&
    (args.timeoutMs === undefined || integer(args.timeoutMs, 0, ATTEMPT_LEASE_MAX_TTL_MS))
  );
}

function isRequest(args: JsonObject): args is JsonObject & AttemptLeaseRequest {
  switch (args.action) {
    case "reserve":
      return (
        only(args, ["action", "seat", "runId", "episodeId", "environmentId", "ttlMs"]) &&
        typeof args.seat === "string" &&
        args.seat.trim() !== "" &&
        isAttemptId(args.runId) &&
        isAttemptId(args.episodeId) &&
        isAttemptId(args.environmentId) &&
        integer(args.ttlMs, ATTEMPT_LEASE_MIN_TTL_MS, ATTEMPT_LEASE_MAX_TTL_MS)
      );
    case "renew":
      return (
        only(args, [...BINDING, "ttlMs", "requestId"]) &&
        validBinding(args) &&
        integer(args.ttlMs, ATTEMPT_LEASE_MIN_TTL_MS, ATTEMPT_LEASE_MAX_TTL_MS) &&
        (args.requestId === undefined || isAttemptId(args.requestId))
      );
    case "release":
    case "revoke":
    case "reset":
      return only(args, BINDING) && validBinding(args);
    case "close":
    case "withdraw":
      return only(args, ["action", "episodeId"]) && isAttemptId(args.episodeId);
    case "inspect":
      return (
        only(args, ["action", "environmentId", "episodeId"]) &&
        (args.environmentId === undefined || isAttemptId(args.environmentId)) &&
        (args.episodeId === undefined || isAttemptId(args.episodeId))
      );
    case "events":
      return validEvents(args);
    default:
      return false;
  }
}

function parseAttemptLease(args: JsonObject | undefined): ParseResult<AttemptLeaseRequest> {
  if (args !== undefined && isRequest(args)) {
    return ok(args);
  }
  return malformed("invalid attempt lease request");
}

function validEnvironment(value: JsonValue | undefined): boolean {
  if (
    value === undefined ||
    !isJsonObjectValue(value) ||
    !isAttemptId(value.environmentId) ||
    !integer(value.fence, 1)
  ) {
    return false;
  }
  if (value.state === "available") {
    return only(value, ["environmentId", "fence", "state"]);
  }
  return (
    only(value, [
      "environmentId",
      "leaseId",
      "generation",
      "fence",
      "state",
      "episodeId",
      "runId",
      "expiresAtMs",
      "endReason",
    ]) &&
    validBinding(value) &&
    isAttemptId(value.episodeId) &&
    isAttemptId(value.runId) &&
    integer(value.expiresAtMs, 0) &&
    ((value.state === "leased" && value.endReason === null) ||
      (value.state === "quarantined" && isAttemptEndReason(value.endReason)))
  );
}

function validResult(value: JsonObject): boolean {
  if (Array.isArray(value.events)) {
    return (
      only(value, ["producerEpoch", "events", "nextSeq", "nextCursor", "hasMore", "status"]) &&
      (value.status === "ok" ||
        value.status === "lost" ||
        value.status === "closed" ||
        value.status === "revoked") &&
      integer(value.nextSeq, 0) &&
      integer(value.nextCursor, 0) &&
      typeof value.hasMore === "boolean" &&
      value.events.length <= MAX_PAGE &&
      value.events.every(
        (event: JsonValue) =>
          validateAttemptEvidenceRecord(event) && event.producer_epoch === value.producerEpoch,
      )
    );
  }
  if (Array.isArray(value.environments)) {
    return (
      only(value, ["producerEpoch", "environments", "hasMore"]) &&
      typeof value.hasMore === "boolean" &&
      value.environments.length <= MAX_PAGE &&
      value.environments.every(validEnvironment)
    );
  }
  if (typeof value.idempotentReplay !== "boolean") {
    return false;
  }
  if (value.status === "closed" || value.status === "revoked") {
    return only(value, ["producerEpoch", "status", "idempotentReplay"]);
  }
  return only(value, ["producerEpoch", "lease", "idempotentReplay"]) && validEnvironment(value.lease);
}

function readAttemptLeaseReply(value: JsonValue): ParseResult<JsonObject> {
  if (isJsonObjectValue(value) && isAttemptId(value.producerEpoch) && validResult(value)) {
    return ok(value);
  }
  return malformed("invalid attempt lease reply");
}

export type { AttemptLeaseRequest };
export {
  ATTEMPT_LEASE_MAX_TTL_MS,
  ATTEMPT_LEASE_MIN_TTL_MS,
  ATTEMPT_LEASES_CAPABILITY,
  ATTEMPT_LEASES_VERB,
  parseAttemptLease,
  readAttemptLeaseReply,
  validBinding,
};
