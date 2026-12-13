import { expect, test } from "bun:test";
import fc from "fast-check";
import { parseTaskSignal, readTaskSignalReply, TASK_KEYS } from "./task-signals.ts";
import { MAX_WAIT_MS } from "./waits.ts";

test("neither a request nor a returned event admits extra metadata of any shape", () => {
  const ids = {
    [TASK_KEYS.task]: "5f7bb235-ea49-4dcf-b21d-cacf412e6bb5",
    [TASK_KEYS.episode]: "487d29fc-3979-4022-926b-ba35cc9ca1c4",
    [TASK_KEYS.event]: "a6f46a48-1129-45ff-93be-607534e9a159",
  };
  const event = {
    ...ids,
    source: "seatd",
    kind: "completion",
    provenance: "reported",
    role: "worker",
    [TASK_KEYS.timestamp]: 1_797_000_000_000,
  };
  const request = { action: "report", seat: "demo", kind: "completion", [TASK_KEYS.task]: ids.task_id };
  expect(parseTaskSignal(request).ok).toBe(true);
  expect(readTaskSignalReply({ events: [event] }).ok).toBe(true);
  fc.assert(
    fc.property(fc.string(), fc.jsonValue(), (name, value) => {
      const extra = { [`x_${name}`]: value };
      expect(parseTaskSignal({ ...request, ...extra }).ok).toBe(false);
      expect(readTaskSignalReply({ ...event, ...extra }).ok).toBe(false);
      expect(readTaskSignalReply({ events: [event, { ...event, ...extra }] }).ok).toBe(false);
    }),
  );
});

test("an event is held to its lifecycle: no negative time, and a parent only on a child's distinct opening", () => {
  const task = "5f7bb235-ea49-4dcf-b21d-cacf412e6bb5";
  const parent = "0c6c0bb4-0f4e-4b8e-9a43-1f3a4ad1e6c2";
  const opening = {
    source: "seatd",
    [TASK_KEYS.event]: "a6f46a48-1129-45ff-93be-607534e9a159",
    [TASK_KEYS.episode]: "487d29fc-3979-4022-926b-ba35cc9ca1c4",
    [TASK_KEYS.task]: task,
    [TASK_KEYS.timestamp]: 0,
    role: "worker",
    kind: "seat_live",
    provenance: "observed",
  };
  expect(readTaskSignalReply(opening).ok).toBe(true);
  expect(readTaskSignalReply({ ...opening, [TASK_KEYS.parent]: parent }).ok).toBe(true);
  expect(readTaskSignalReply({ ...opening, [TASK_KEYS.timestamp]: -1 }).ok).toBe(false);
  expect(readTaskSignalReply({ ...opening, [TASK_KEYS.parent]: task }).ok).toBe(false);
  for (const other of [
    { kind: "seat_exited" },
    { kind: "completion", provenance: "reported" },
    { kind: "verifier", provenance: "reported", result: "pass" },
  ]) {
    expect(readTaskSignalReply({ ...opening, ...other }).ok).toBe(true);
    expect(readTaskSignalReply({ ...opening, ...other, [TASK_KEYS.parent]: parent }).ok).toBe(false);
  }
});

test("only an events read carries a deadline, and it stays within the daemon's longest wait", () => {
  const events = { seat: "demo", action: "events", [TASK_KEYS.task]: "5f7bb235-ea49-4dcf-b21d-cacf412e6bb5" };
  const brief = 100;
  for (const timeoutMs of [0, brief, MAX_WAIT_MS]) {
    expect(parseTaskSignal({ ...events, timeoutMs }).ok).toBe(true);
  }
  const fraction = 1.5;
  for (const timeoutMs of [-1, fraction, MAX_WAIT_MS + 1, String(brief)]) {
    expect(parseTaskSignal({ ...events, timeoutMs }).ok).toBe(false);
  }
  expect(parseTaskSignal({ seat: "demo", action: "disable", timeoutMs: brief }).ok).toBe(false);
});
