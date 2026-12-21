import { expect, test } from "bun:test";
import { compare } from "../.seatd/workflows/observe.ts";
import { choose, type Facts } from "../.seatd/workflows/research-policy.ts";
import { sameFraming } from "../.seatd/workflows/research-checks.ts";

test("delegation cannot carry a terminal receipt across a framing change", () => {
  const expected = { protocol_path: "first", experiment_id: "study", topic: "topic", protocol_sha256: "original" };
  expect(sameFraming(expected, { ...expected })).toBeTrue();
  for (const key of Object.keys(expected)) {
    expect(sameFraming(expected, { ...expected, [key]: "changed" })).toBeFalse();
  }
  expect(sameFraming({}, {})).toBeFalse();
});

const idle: Facts = {
  agent: { state: "idle", pending_messages: 0 }, progress: "p", waits: [], in_flight: [], receipts_since_wake: [],
};

test("a busy agent is never interrupted; a failure breaks a supervisor wait but not an inbox fence", () => {
  const pending = { ...idle, in_flight: [{ channel: "panel", mode: "panel" }] };
  const failure = { ...pending, receipts_since_wake: [{ channel: "room", mode: "room", ok: false }] };
  expect(choose(pending, {}).outcome).toBe("quiet");
  expect(choose(failure, {}).outcome).toBe("wake");
  expect(choose({ ...failure, agent: { ...idle.agent, pending_messages: 1 } }, {}).outcome).toBe("quiet");
  expect(choose({ ...failure, agent: { state: "working", pending_messages: 0 } }, {}).outcome).toBe("quiet");
  expect(choose(idle, { woke_at_progress: "p", stalled: 2 }).outcome).toBe("pause");
  expect(choose(idle, { woke_at_progress: "q", stalled: 2 }).outcome).toBe("wake");
});

test("notice budget: report failures, then waits, and only channels that fit", () => {
  const receipts = Array.from({ length: 10 }, (_, i) => ({
    channel: "room-" + i, mode: "room", ok: i !== 9, path: "a".repeat(650),
  }));
  const facts = { ...idle, receipts_since_wake: receipts,
    waits: [{ wait_id: 5, resolved: true, kind: "time", target: "1", reason: "fixture", resolution: "landed" }] };
  const { output } = choose(facts, {});
  expect(output.wait_ids).toEqual([5]);
  expect(output.channels).toEqual(["room-9", "room-0", "room-1", "room-2"]);
  expect(output.brief).not.toContain("room-3");
});

test("shadow checks actual delivery and memory independently, and never counts unconfirmed delivery", () => {
  const facts = { ...idle, receipts_since_wake: [{ mode: "room", channel: "test", ok: true }] };
  const delivery = { channels: ["test"], wait_ids: [], message_id: "unique" };
  const event = { seq: 1, workflow_sha: "v1", facts, detail: delivery, kind: "decision",
    actions: [{ type: "wake", why: "something finished" }] };
  const wake = { ...event, seq: 2, kind: "wake", acknowledged: delivery, outbox: { ...delivery, workflow_sha: "v1",
    state: "delivered", memory: { woke_at_progress: "p", stalled: 0 } } };
  expect(compare([event, wake])).toMatchObject({ matched: true, deliveries: 1 });
  expect(compare([event])).toMatchObject({ matched: false, unconfirmed: 1, deliveries: 0 });
  expect(compare([event, { ...wake, detail: { ...delivery, channels: [] } }]).matched).toBeFalse();
  expect(compare([event, { ...wake, outbox: { ...wake.outbox, memory: {} } }]).matched).toBeFalse();
  expect(compare([event, { ...wake, acknowledged: { ...delivery, channels: [] } }]).matched).toBeFalse();
  expect(compare([event, wake, wake]).matched).toBeFalse();
  expect(compare([{ ...event, actions: [] }]).matched).toBeFalse();
});
