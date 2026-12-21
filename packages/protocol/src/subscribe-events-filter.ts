import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

/*
 * A `subscribeEvents` filter, behind `subscribe-events-filter`: the event kinds a subscriber wants, and the principal
 * whose seats it wants them of. A filter only narrows: the scope and the caller's grant decide what the stream may
 * carry, and the filter leaves out part of that. `diverged` is always sent, since it says events were lost. A
 * daemon without the capability ignores the fields and sends everything, so a client sends them only to a daemon
 * that lists it, and the daemon's acknowledgement names the filter it applies.
 */

const FILTER_KINDS = ["spawned", "activity", "exit", "output"] as const;

type FilterKind = (typeof FILTER_KINDS)[number];

const KIND_SET: ReadonlySet<JsonValue> = new Set<JsonValue>(FILTER_KINDS);

const KIND_LIST = FILTER_KINDS.join(", ");

function isFilterKind(value: JsonValue): value is FilterKind {
  return KIND_SET.has(value);
}

function parseKinds(
  value: JsonValue | undefined,
  what: string,
): ParseResult<readonly FilterKind[] | undefined> {
  if (value === undefined) {
    return ok(undefined);
  }
  if (!Array.isArray(value) || value.length === 0) {
    return malformed(`${what} kinds must be a non-empty list of ${KIND_LIST}`);
  }
  const kinds: FilterKind[] = [];
  for (const kind of value) {
    if (!isFilterKind(kind)) {
      return malformed(`${what} kinds names ${JSON.stringify(kind)}, not one of ${KIND_LIST}`);
    }
    if (kinds.includes(kind)) {
      return malformed(`${what} kinds names ${kind} twice`);
    }
    kinds.push(kind);
  }
  return ok(kinds);
}

function parseRequester(value: JsonValue | undefined, what: string): ParseResult<string | undefined> {
  if (value === undefined) {
    return ok(undefined);
  }
  if (typeof value !== "string" || value.length === 0) {
    return malformed(`${what} requester must be a non-empty principal`);
  }
  return ok(value);
}

/** Offered behind this capability: `subscribeEvents`' `kinds` and `requester`. */
export const SUBSCRIBE_EVENTS_FILTER_CAPABILITY = "subscribe-events-filter";
export const SUBSCRIBE_EVENTS_FILTER_PLACE = 57;

/** The kinds a subscriber may ask for. A kind added here reaches no older daemon, which lists no capability for it. */
export const SCOPED_FILTER_KINDS: readonly ScopedFilterKind[] = FILTER_KINDS;

export type ScopedFilterKind = FilterKind;

/** What a subscriber narrows its stream to. Each part is absent when it narrows nothing. */
export interface SubscribeEventsFilter {
  /** Only these kinds, besides `diverged`. */
  readonly kinds?: readonly ScopedFilterKind[];
  /** Only seats this principal launched, spelled as `seatd list` shows a requester: `host`, a role, `seat:<name>`. */
  readonly requester?: string;
}

/** The filter `fields` name, or undefined when they name none; `what` names the frame in a refusal. */
export function readSubscribeEventsFilter(
  fields: JsonObject,
  what: string,
): ParseResult<SubscribeEventsFilter | undefined> {
  const kinds = parseKinds(fields.kinds, what);
  if (!kinds.ok) {
    return kinds;
  }
  const requester = parseRequester(fields.requester, what);
  if (!requester.ok) {
    return requester;
  }
  let filter: SubscribeEventsFilter | undefined;
  if (kinds.value !== undefined) {
    filter = { kinds: kinds.value };
  }
  if (requester.value !== undefined) {
    filter = { ...filter, requester: requester.value };
  }
  return ok(filter);
}

/** The fields a filter adds to a request or an acknowledgement, and none for no filter. */
export function writeSubscribeEventsFilter(filter: SubscribeEventsFilter | undefined): JsonObject {
  let fields: JsonObject = {};
  if (filter?.kinds !== undefined) {
    fields = { kinds: [...filter.kinds] };
  }
  if (filter?.requester !== undefined) {
    fields = { ...fields, requester: filter.requester };
  }
  return fields;
}
