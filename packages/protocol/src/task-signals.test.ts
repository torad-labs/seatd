import { expect, test } from "bun:test";
import fc from "fast-check";
import { parseTaskSignal, readTaskSignalReply, TASK_KEYS } from "./task-signals.ts";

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
