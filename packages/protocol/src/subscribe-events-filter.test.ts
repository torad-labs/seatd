import { describe, expect, test } from "bun:test";
import type { JsonObject } from "./json-value.types.ts";
import {
  readSubscribeEventsFilter,
  SUBSCRIBE_EVENTS_FILTER_CAPABILITY,
  SUBSCRIBE_EVENTS_FILTER_PLACE,
  writeSubscribeEventsFilter,
} from "./subscribe-events-filter.ts";
import { parseSubscribeEvents, readSubscribeEventsAck } from "./verb-subscribe-events.ts";
import { VERB_ADDED_CAPABILITIES } from "./verbs.ts";

const PLACE = 57;

describe("subscribeEvents filter", () => {
  test("is offered at its own place, after the subscription's", () => {
    expect(SUBSCRIBE_EVENTS_FILTER_PLACE).toBe(PLACE);
    expect(
      VERB_ADDED_CAPABILITIES.find((added) => added.capability === SUBSCRIBE_EVENTS_FILTER_CAPABILITY),
    ).toEqual({ capability: SUBSCRIBE_EVENTS_FILTER_CAPABILITY, place: PLACE, optIn: undefined });
  });

  test("a subscription naming no filter parses and acknowledges as it did before", () => {
    expect(parseSubscribeEvents({ scope: "all" })).toEqual({ ok: true, value: { scope: "all" } });
    expect(readSubscribeEventsFilter({ scope: "all" }, "subscribeEvents")).toEqual({
      ok: true,
      value: undefined,
    });
    expect(writeSubscribeEventsFilter(undefined)).toEqual({});
  });

  test("kinds and requester round-trip through the request and the acknowledgement", () => {
    const filter = { kinds: ["spawned", "exit"] as const, requester: "seat:lead" };
    const wire: JsonObject = { scope: "group", group: "workers", ...writeSubscribeEventsFilter(filter) };
    expect(wire).toEqual({
      scope: "group",
      group: "workers",
      kinds: ["spawned", "exit"],
      requester: "seat:lead",
    });
    expect(parseSubscribeEvents(wire)).toEqual({
      ok: true,
      value: {
        scope: "group",
        group: "workers",
        filter: { kinds: ["spawned", "exit"], requester: "seat:lead" },
      },
    });
    expect(readSubscribeEventsAck({ subscribed: true, scope: "all", kinds: ["output"] })).toEqual({
      ok: true,
      value: { isSubscribed: true, scope: "all", filter: { kinds: ["output"] } },
    });
  });

  test("refuses an empty, unknown or repeated kind and an empty or non-string requester", () => {
    const refused = [
      { kinds: [] },
      { kinds: "exit" },
      { kinds: ["screen"] },
      { kinds: ["exit", "exit"] },
      { requester: "" },
      { requester: 7 },
    ].map((fields) => parseSubscribeEvents({ scope: "all", ...fields }).ok);
    expect(refused).toEqual([false, false, false, false, false, false]);
  });
});
