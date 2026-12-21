import { describe, expect, test } from "bun:test";
import { buildScopedEventFrame } from "./frame-builders.ts";
import { readEventFrame } from "./inbound-event-frame.ts";
import type { JsonObject } from "./json-value.types.ts";
import {
  readSubscribeEventsFilter,
  SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY,
  SUBSCRIBE_EVENTS_ASSESSED_PLACE,
  SUBSCRIBE_EVENTS_FILTER_CAPABILITY,
  SUBSCRIBE_EVENTS_FILTER_PLACE,
  writeSubscribeEventsFilter,
} from "./subscribe-events-filter.ts";
import { parseSubscribeEvents, readSubscribeEventsAck } from "./verb-subscribe-events.ts";
import { VERB_ADDED_CAPABILITIES } from "./verbs.ts";

const PLACE = 57;
const ASSESSED_PLACE = 58;
const SEQ = 9;
const PID = 41;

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

describe("subscribeEvents assessed state", () => {
  test("the assessed state is offered at its own place, after the filter's", () => {
    expect(SUBSCRIBE_EVENTS_ASSESSED_PLACE).toBe(ASSESSED_PLACE);
    expect(
      VERB_ADDED_CAPABILITIES.find((added) => added.capability === SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY),
    ).toEqual({ capability: SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY, place: ASSESSED_PLACE, optIn: undefined });
  });

  test("assessed round-trips through the request and the acknowledgement, alone or beside a filter", () => {
    expect(writeSubscribeEventsFilter({ assessed: true })).toEqual({ assessed: true });
    expect(parseSubscribeEvents({ scope: "all", assessed: true })).toEqual({
      ok: true,
      value: { scope: "all", filter: { assessed: true } },
    });
    expect(
      readSubscribeEventsAck({ subscribed: true, scope: "all", kinds: ["activity"], assessed: true }),
    ).toEqual({
      ok: true,
      value: { isSubscribed: true, scope: "all", filter: { kinds: ["activity"], assessed: true } },
    });
  });
});

describe("subscribeEvents assessed refusals", () => {
  test("refuses an assessed that is anything but true", () => {
    const refused = [{ assessed: false }, { assessed: "true" }, { assessed: 1 }, { assessed: null }].map(
      (fields) => parseSubscribeEvents({ scope: "all", ...fields }).ok,
    );
    expect(refused).toEqual([false, false, false, false]);
  });
});

describe("subscribeEvents assessed events", () => {
  test("an activity event carries the assessed state after every earlier field, and reads back with it", () => {
    const plain = buildScopedEventFrame({
      kind: "activity",
      seat: "worker",
      group: null,
      pid: PID,
      io: "pty",
      activity: "working",
      seq: SEQ,
    });
    const assessed = buildScopedEventFrame({
      kind: "activity",
      seat: "worker",
      group: null,
      pid: PID,
      io: "pty",
      activity: "working",
      seq: SEQ,
      assessedActivity: "unknown",
    });
    expect(JSON.stringify(assessed)).toBe(
      `${JSON.stringify(plain).slice(0, -1)},"assessedActivity":"unknown"}`,
    );
    expect(readEventFrame(assessed)).toEqual({
      ok: true,
      value: {
        kind: "activity",
        seat: "worker",
        group: null,
        pid: PID,
        io: "pty",
        activity: "working",
        seq: SEQ,
        assessedActivity: "unknown",
      },
    });
    expect(readEventFrame({ ...plain, assessedActivity: "busy" }).ok).toBe(false);
  });
});
