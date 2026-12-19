import { describe, expect, test } from "bun:test";
import { buildEventFrame, buildScopedEventFrame } from "./frame-builders.ts";
import { readInboundFrame } from "./inbound-frame.ts";
import {
  parseSubscribeEvents,
  readSubscribeEventsAck,
  SUBSCRIBE_EVENTS_CAPABILITY,
  SUBSCRIBE_EVENTS_VERB,
} from "./verb-subscribe-events.ts";
import { VERB_ADDED_CAPABILITIES, VERB_TABLE } from "./verbs.ts";

const EXPECTED_PLACE = 54;
const WORKER_PID = 4201;
const PIPE_PID = 5100;

describe("subscribeEvents verb spec and parsers", () => {
  test("is registered in the verb table with attach denied and capability at place 54", () => {
    expect(VERB_TABLE.subscribeEvents).toBe(SUBSCRIBE_EVENTS_VERB);
    expect(SUBSCRIBE_EVENTS_VERB.access).toEqual({ callers: "everyone", attach: "never", web: "watch" });
    expect(SUBSCRIBE_EVENTS_VERB.targetArgument).toBeUndefined();
    expect(SUBSCRIBE_EVENTS_VERB.capability).toBe(SUBSCRIBE_EVENTS_CAPABILITY);
    expect(VERB_ADDED_CAPABILITIES.find((added) => added.capability === SUBSCRIBE_EVENTS_CAPABILITY)).toEqual(
      {
        capability: SUBSCRIBE_EVENTS_CAPABILITY,
        place: EXPECTED_PLACE,
        optIn: undefined,
      },
    );
  });

  test("parses valid scope arguments and rejects malformed combinations", () => {
    expect(parseSubscribeEvents({ scope: "all" })).toEqual({ ok: true, value: { scope: "all" } });
    expect(parseSubscribeEvents({ scope: "group", group: "workers" })).toEqual({
      ok: true,
      value: { scope: "group", group: "workers" },
    });
    expect(parseSubscribeEvents(undefined).ok).toBe(false);
    expect(parseSubscribeEvents({ scope: "all", group: "workers" }).ok).toBe(false);
    expect(parseSubscribeEvents({ scope: "group" }).ok).toBe(false);
    expect(parseSubscribeEvents({ scope: "group", group: "" }).ok).toBe(false);
    expect(parseSubscribeEvents({ scope: "seat", seat: "alpha" }).ok).toBe(false);
  });

  test("reads subscribeEvents acknowledgements", () => {
    expect(readSubscribeEventsAck({ subscribed: true, scope: "all" })).toEqual({
      ok: true,
      value: { isSubscribed: true, scope: "all" },
    });
    expect(readSubscribeEventsAck({ subscribed: true, scope: "group", group: "workers" })).toEqual({
      ok: true,
      value: { isSubscribed: true, scope: "group", group: "workers" },
    });
    expect(readSubscribeEventsAck({ subscribed: false, scope: "all" }).ok).toBe(false);
    expect(readSubscribeEventsAck({ subscribed: true, scope: "group" }).ok).toBe(false);
    expect(readSubscribeEventsAck({ subscribed: true, scope: "other" }).ok).toBe(false);
  });
});

describe("scoped event frame serialization", () => {
  test("round-trips spawned scoped event frames with append-at-end key order", () => {
    const spawned = buildScopedEventFrame({
      kind: "spawned",
      seat: "worker-1",
      group: "workers",
      pid: WORKER_PID,
      io: "pty",
      activity: "working",
      seq: 1,
    });
    expect(Object.keys(spawned)).toEqual(["type", "event", "seat", "group", "pid", "io", "activity", "seq"]);
    expect(readInboundFrame(spawned)).toEqual({
      ok: true,
      value: {
        kind: "event",
        event: {
          kind: "spawned",
          seat: "worker-1",
          group: "workers",
          pid: WORKER_PID,
          io: "pty",
          activity: "working",
          seq: 1,
        },
      },
    });
  });
});

describe("scoped exit event frame serialization", () => {
  test("round-trips exit scoped event frames and preserves protocol-1 plain frames", () => {
    const exited = buildScopedEventFrame({
      kind: "exit",
      seat: "worker-2",
      group: null,
      pid: PIPE_PID,
      io: "pipe",
      activity: "dead",
      exitCode: 0,
      signal: null,
      seq: 2,
    });
    expect(Object.keys(exited)).toEqual([
      "type",
      "event",
      "seat",
      "group",
      "pid",
      "io",
      "activity",
      "exitCode",
      "signal",
      "seq",
    ]);
    expect(readInboundFrame(exited)).toEqual({
      ok: true,
      value: {
        kind: "event",
        event: {
          kind: "exit",
          seat: "worker-2",
          group: null,
          pid: PIPE_PID,
          io: "pipe",
          activity: "dead",
          exitCode: 0,
          seq: 2,
        },
      },
    });
    expect(readInboundFrame(buildEventFrame("output", "worker-1"))).toEqual({
      ok: true,
      value: { kind: "event", event: { kind: "output", seat: "worker-1" } },
    });
  });
});
