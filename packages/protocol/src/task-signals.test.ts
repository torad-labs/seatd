import { expect, test } from "bun:test";
import fc from "fast-check";
import type { JsonObject } from "./json-value.types.ts";
import { parseTaskSignal, readTaskSignalReply, TASK_KEYS } from "./task-signals.ts";
import { MAX_WAIT_MS } from "./waits.ts";

const sha1Length = 40;
const sha256Length = 64;
const tooLong = 17;
const commit = "a".repeat(sha1Length);
const digest = "B".repeat(sha256Length);
const evidence: JsonObject = {
  [TASK_KEYS.checkExitCode]: 1,
  [TASK_KEYS.checkCommit]: commit,
  [TASK_KEYS.checkDigest]: digest,
};
const observed = [
  { kind: "seat_live" },
  { kind: "seat_exited" },
  { kind: "retry", attempt: 2 },
  { kind: "permission_wait", [TASK_KEYS.waitKind]: "waiting" },
  { kind: "permission_wait", [TASK_KEYS.waitKind]: "approval" },
  { kind: "permission_wait", [TASK_KEYS.waitKind]: "question" },
  { kind: "stall_detected", [TASK_KEYS.idleMs]: 0 },
  { kind: "budget_exceeded", tokens: 3, [TASK_KEYS.budgetTokens]: 2 },
  { kind: "exit_status", termination: "nonzero", [TASK_KEYS.exitCode]: 42 },
  { kind: "exit_status", termination: "signaled", [TASK_KEYS.exitSignal]: "SIGTERM" },
  { kind: "exit_status", termination: "fault" },
];
const verifier = { kind: "verifier", result: "pass" };
const reported: JsonObject[] = [
  { kind: "intervention" },
  { kind: "correction" },
  { kind: "completion" },
  verifier,
  { ...verifier, [TASK_KEYS.checkExitCode]: 0 },
  { ...verifier, result: "fail", ...evidence },
];

test("only enable accepts the explicit extended opt-in", () => {
  const enable = {
    action: "enable",
    seat: "demo",
    role: "worker",
    [TASK_KEYS.episode]: "487d29fc-3979-4022-926b-ba35cc9ca1c4",
  };
  expect(parseTaskSignal(enable).ok).toBe(true);
  expect(parseTaskSignal({ ...enable, extended: true }).ok).toBe(true);
  for (const extended of [false, null, 1, "true", {}, []]) {
    expect(parseTaskSignal({ ...enable, extended })).toMatchObject({
      ok: false,
      error: { code: "MALFORMED" },
    });
  }
  const task = { seat: "demo", [TASK_KEYS.task]: "5f7bb235-ea49-4dcf-b21d-cacf412e6bb5" };
  for (const request of [
    { seat: "demo", action: "disable" },
    { ...task, action: "events" },
    { ...task, action: "report", kind: "completion" },
  ]) {
    expect(parseTaskSignal({ ...request, extended: true }).ok).toBe(false);
  }
});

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
  const events = [
    ...observed.map((fields) => ({ ...event, ...fields, provenance: "observed" })),
    ...reported.map((fields) => ({ ...event, ...fields })),
  ];
  expect(readTaskSignalReply({ events }).ok).toBe(true);
  for (const signal of events) {
    let provenance = "observed";
    if (signal.provenance === "observed") {
      provenance = "reported";
    }
    expect(readTaskSignalReply({ ...signal, provenance }).ok).toBe(false);
  }
  expect(parseTaskSignal({ ...request, ...verifier, ...evidence }).ok).toBe(false);
  fc.assert(
    fc.property(fc.string(), fc.jsonValue(), (name, value) => {
      const extra = { [`x_${name}`]: value };
      expect(parseTaskSignal({ ...request, ...extra }).ok).toBe(false);
      for (const signal of events) {
        const invalid = { ...signal, ...extra };
        expect(readTaskSignalReply(invalid).ok).toBe(false);
        expect(readTaskSignalReply({ events: [event, invalid] }).ok).toBe(false);
      }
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
  const checked = { ...opening, ...verifier, provenance: "reported" };
  for (const invalid of [
    { kind: "seat_exited", [TASK_KEYS.exitCode]: 0 },
    { kind: "retry", attempt: 0 },
    { kind: "retry", attempt: Number.MAX_SAFE_INTEGER + 1 },
    { kind: "permission_wait", [TASK_KEYS.waitKind]: "yes?" },
    { kind: "stall_detected", [TASK_KEYS.idleMs]: -1 },
    { kind: "budget_exceeded", tokens: 1, [TASK_KEYS.budgetTokens]: 0 },
    { kind: "budget_exceeded", tokens: -1, [TASK_KEYS.budgetTokens]: 1 },
    { kind: "exit_status", termination: "unknown" },
    { kind: "exit_status", termination: "nonzero", [TASK_KEYS.exitCode]: -1 },
    { kind: "exit_status", termination: "signaled", [TASK_KEYS.exitSignal]: "SIG KILL" },
    { kind: "exit_status", termination: "signaled", [TASK_KEYS.exitSignal]: "S".repeat(tooLong) },
    { ...checked, [TASK_KEYS.checkCommit]: "HEAD" },
    { ...checked, [TASK_KEYS.checkDigest]: commit },
    { ...checked, [TASK_KEYS.checkExitCode]: -1 },
    { ...checked, [TASK_KEYS.checkExitCode]: 0.5 },
    { ...checked, program: digest },
    { kind: "intervention", provenance: "reported", ...evidence },
  ]) {
    expect(readTaskSignalReply({ ...opening, ...invalid }).ok).toBe(false);
  }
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
