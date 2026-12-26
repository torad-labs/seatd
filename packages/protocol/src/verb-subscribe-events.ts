import { argumentsOf, rawField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { objectOf, requireString } from "./result-field-readers.ts";
import {
  readSubscribeEventsFilter,
  SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY,
  SUBSCRIBE_EVENTS_ASSESSED_PLACE,
  SUBSCRIBE_EVENTS_FILTER_CAPABILITY,
  SUBSCRIBE_EVENTS_FILTER_PLACE,
  type SubscribeEventsFilter,
} from "./subscribe-events-filter.ts";
import type { VerbSpec } from "./verb-spec.ts";

/*
 * `subscribeEvents`: group-scoped and daemon-wide push event stream (`seatd subscribe --group / --all`).
 * Behind its own capability so older daemons refuse cleanly while single-seat `subscribe` stays
 * byte-identical to wire protocol 1. Attach tokens are strictly refused (`attach: "never"`). A request may narrow
 * its stream with a filter (`subscribe-events-filter`); one that names none is answered exactly as before.
 */

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly subscribeEvents: VerbShape<SubscribeEventsArguments, SubscribeEventsAck>;
  }
}

/** Offered behind this capability: the `subscribeEvents` verb and its scoped event stream. */
const SUBSCRIBE_EVENTS_CAPABILITY = "subscribe-events";
const CAPABILITY_PLACE = 54;

/** What a request narrows its stream to, present only when it names a filter. */
interface Filtered {
  readonly filter?: SubscribeEventsFilter;
}

type SubscribeEventsArguments = (
  | { readonly scope: "all" }
  | { readonly scope: "group"; readonly group: string }
) &
  Filtered;

type SubscribeEventsAck = (
  | { readonly isSubscribed: true; readonly scope: "all" }
  | { readonly isSubscribed: true; readonly scope: "group"; readonly group: string }
) &
  Filtered;

function withFilter<Value extends object>(
  value: Value,
  filter: SubscribeEventsFilter | undefined,
): Value & Filtered {
  if (filter === undefined) {
    return value;
  }
  return { ...value, filter };
}

function parseSubscribeEvents(args: JsonObject | undefined): ParseResult<SubscribeEventsArguments> {
  const fields = argumentsOf(args);
  const scope = rawField(fields, "scope");
  const group = rawField(fields, "group");
  const filter = readSubscribeEventsFilter(fields, "subscribeEvents");
  if (!filter.ok) {
    return filter;
  }
  if (scope === "all") {
    if (group !== undefined) {
      return malformed("subscribeEvents scope 'all' does not accept group");
    }
    return ok(withFilter({ scope: "all" }, filter.value));
  }
  if (scope === "group") {
    if (typeof group !== "string" || group.length === 0) {
      return malformed("subscribeEvents scope 'group' requires a non-empty group");
    }
    return ok(withFilter({ scope: "group", group }, filter.value));
  }
  return malformed("subscribeEvents requires scope 'all' or 'group'");
}

function readSubscribeEventsAck(result: JsonValue): ParseResult<SubscribeEventsAck> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  if (shape.value.subscribed !== true) {
    return malformed("reply has no subscribed");
  }
  const { scope } = shape.value;
  const filter = readSubscribeEventsFilter(shape.value, "reply");
  if (!filter.ok) {
    return filter;
  }
  if (scope === "all") {
    return ok(withFilter({ isSubscribed: true, scope: "all" }, filter.value));
  }
  if (scope === "group") {
    const group = requireString(shape.value, "group");
    if (!group.ok) {
      return group;
    }
    return ok(withFilter({ isSubscribed: true, scope: "group", group: group.value }, filter.value));
  }
  return malformed("reply has invalid scope");
}

const SUBSCRIBE_EVENTS_VERB: VerbSpec<SubscribeEventsArguments, SubscribeEventsAck> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "watch",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
    isRealmFiltered: true,
  },
  waits: false,
  targetArgument: undefined,
  capability: SUBSCRIBE_EVENTS_CAPABILITY,
  addedCapabilities: [
    { capability: SUBSCRIBE_EVENTS_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined },
    {
      capability: SUBSCRIBE_EVENTS_FILTER_CAPABILITY,
      place: SUBSCRIBE_EVENTS_FILTER_PLACE,
      optIn: undefined,
    },
    {
      capability: SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY,
      place: SUBSCRIBE_EVENTS_ASSESSED_PLACE,
      optIn: undefined,
    },
  ],
  parseArguments: parseSubscribeEvents,
  readResult: readSubscribeEventsAck,
};

export type { SubscribeEventsAck, SubscribeEventsArguments };
export { parseSubscribeEvents, readSubscribeEventsAck, SUBSCRIBE_EVENTS_CAPABILITY, SUBSCRIBE_EVENTS_VERB };
