import { describe, expect, test } from "bun:test";
import { type FleetTask, parseFleetRequest, readFleetReply } from "./fleet.ts";

const assignment = { action: "assign", id: "build", seat: "worker", goal: "release", criteria: "ci" };

describe("fleet wire contract", () => {
  test("only explicit short references enter an assignment", () => {
    expect(parseFleetRequest({ ...assignment, dependsOn: ["lint"], budgetTokens: 200 }).ok).toBe(true);
    expect(parseFleetRequest({ ...assignment, dependsOn: ["build"] }).ok).toBe(false);
    expect(parseFleetRequest({ ...assignment, dependsOn: ["x", "x"] }).ok).toBe(false);
    expect(parseFleetRequest({ ...assignment, prompt: "unwanted" }).ok).toBe(false);
    expect(parseFleetRequest({ ...assignment, goal: "bad\nlabel" }).ok).toBe(false);
    expect(parseFleetRequest({ ...assignment, budgetTokens: -1 }).ok).toBe(false);
  });
  test("a worker cannot silently direct a report to the latest attempt", () => {
    const report = { action: "report", id: "build", artifact: "commit-1" };
    expect(parseFleetRequest(report).ok).toBe(false);
    expect(parseFleetRequest({ ...report, attempt: 1 }).ok).toBe(true);
    expect(parseFleetRequest({ ...report, attempt: 1, verifier: "self" }).ok).toBe(false);
  });
  test("dispatch names one attempt; the caller cannot select its receipt or destination", () => {
    const key = { id: "build", attempt: 1 };
    const send = { ...key, action: "dispatch", text: "brief" };
    expect(parseFleetRequest(send).ok).toBe(true);
    expect(parseFleetRequest({ ...send, seat: "other" }).ok).toBe(false);
    expect(parseFleetRequest({ ...send, text: " " }).ok).toBe(false);
    expect(parseFleetRequest({ ...key, action: "link", messageId: "other" }).ok).toBe(false);
    expect(parseFleetRequest({ ...key, action: "approve-budget", budgetTokens: 20 }).ok).toBe(true);
    expect(parseFleetRequest({ ...key, action: "approve-budget", budgetTokens: 0 }).ok).toBe(false);
  });
  test("a discontinuity is explicit; no malformed row is accepted", () => {
    const snapshot = { cursor: "boot:1", isReset: true, seats: [], tasks: [], events: [] };
    expect(readFleetReply(snapshot).ok).toBe(true);
    expect(readFleetReply({ ...snapshot, seats: [{}] }).ok).toBe(false);
    expect(readFleetReply({ ...snapshot, tasks: [assignment] }).ok).toBe(false);
    expect(readFleetReply({ ...snapshot, events: [null] }).ok).toBe(false);
  });
});

const sha1Length = 40;
const sha256Length = 64;
const commit = "a".repeat(sha1Length);
const check: NonNullable<FleetTask["check"]> = { commit, digest: "b".repeat(sha256Length) };
const verifier = `git:${commit} exit:0 sha256:${check.digest}`;
const verified: FleetTask = {
  id: assignment.id,
  seat: assignment.seat,
  goal: assignment.goal,
  criteria: assignment.criteria,
  seatId: "worker-1",
  attempt: 1,
  state: "verified",
  artifact: "AAAAAAA",
  verifier,
  dependsOn: [],
  createdAt: 1,
  updatedAt: 2,
  workingMs: 1,
  blockedMs: 0,
  corrections: 0,
};

test("a failed check names an attempt, nonzero exit and exact Git and digest identities only", () => {
  const failure = { action: "check-failed", id: assignment.id, attempt: 1, exitCode: 1, ...check };
  expect(parseFleetRequest(failure).ok).toBe(true);
  expect(parseFleetRequest({ ...failure, commit: check.digest }).ok).toBe(true);
  for (const bad of [
    { attempt: 0 },
    { exitCode: 0 },
    { exitCode: -1 },
    { exitCode: 0.5 },
    { commit: "abc1234" },
    { digest: commit },
    { program: check.digest },
    { output: "private" },
  ]) {
    expect(parseFleetRequest({ ...failure, ...bad }).ok).toBe(false);
  }
});

test("only verify can carry check evidence, and matching text alone is still manual", () => {
  const verify = { action: "verify", id: assignment.id, attempt: 1, verifier };
  expect<unknown>(parseFleetRequest(verify)).toEqual({ ok: true, value: verify });
  expect<unknown>(readFleetReply({ task: verified })).toEqual({ ok: true, value: { task: verified } });
  expect<unknown>(parseFleetRequest({ ...verify, check })).toEqual({ ok: true, value: { ...verify, check } });
  expect(parseFleetRequest({ ...verify, check, verifier: "unrelated" }).ok).toBe(false);
  expect(parseFleetRequest({ ...assignment, check }).ok).toBe(false);
  expect(
    parseFleetRequest({ action: "report", id: assignment.id, attempt: 1, artifact: commit, check }).ok,
  ).toBe(false);
  for (const invalid of [
    null,
    true,
    {},
    { ...check, commit: "aaaaaaa" },
    { ...check, digest: commit },
    { ...check, digest: "g".repeat(sha256Length) },
    { ...check, output: "private" },
    { ...check, program: "/private/check" },
    { ...check, program: null },
    { ...check, program: commit },
  ]) {
    expect(parseFleetRequest({ ...verify, check: invalid }).ok).toBe(false);
    expect(readFleetReply({ task: { ...verified, check: invalid } }).ok).toBe(false);
  }
});

test("a verification preserves its program hash while legacy evidence remains readable", () => {
  const bound = { ...check, program: "c".repeat(sha256Length) };
  const request = { action: "verify", id: assignment.id, attempt: 1, verifier, check: bound };
  expect<unknown>(parseFleetRequest(request)).toEqual({ ok: true, value: request });
  for (const evidence of [check, bound]) {
    const value = { task: { ...verified, check: evidence } };
    expect<unknown>(readFleetReply(value)).toEqual({ ok: true, value });
  }
});

test("a checked task identifies the reported commit, including abbreviated SHA-256 reports", () => {
  for (const full of [commit, "a".repeat(sha256Length)]) {
    const task = { ...verified, verifier: "original attestation", check: { ...check, commit: full } };
    expect<unknown>(readFleetReply({ task })).toEqual({ ok: true, value: { task } });
    for (const artifact of ["aa", "bbbbbba", "HEAD"]) {
      expect(readFleetReply({ task: { ...task, artifact } }).ok).toBe(false);
    }
    expect(readFleetReply({ task: { ...task, state: "reported" } }).ok).toBe(false);
  }
});

test("snapshots preserve optional recovery and a bounded intervention history", () => {
  const snapshot = { cursor: "boot:2", isReset: false, seats: [], tasks: [], events: [] };
  expect<unknown>(readFleetReply(snapshot)).toEqual({ ok: true, value: snapshot });
  const row = { id: "worker-1", seat: "worker", at: 1, questions: 1, approvals: 0, kind: "observed" };
  const tasks = ["reconnected", "interrupted", "exited", "replaced", "unavailable", "survived"].map(
    (recovery) => ({ ...verified, recovery, check }),
  );
  const limit = 64;
  const interventions = Array.from({ length: limit }, () => row);
  const value = { ...snapshot, tasks, interventions };
  expect<unknown>(readFleetReply(value)).toEqual({ ok: true, value });
  expect(readFleetReply({ ...snapshot, interventions: [...interventions, row] }).ok).toBe(false);
  expect(readFleetReply({ task: { ...verified, recovery: "unknown" } }).ok).toBe(false);
  for (const kind of ["changed", "closed", "ended"]) {
    expect(readFleetReply({ ...snapshot, interventions: [{ ...row, kind }] }).ok).toBe(true);
  }
  const fraction = 0.5;
  for (const fields of [
    { id: "" },
    { seat: "a\nb" },
    { kind: "lost" },
    { at: fraction },
    { questions: -1 },
    { approvals: null },
  ]) {
    expect(readFleetReply({ ...snapshot, interventions: [{ ...row, ...fields }] }).ok).toBe(false);
  }
});

const seat = {
  seat: "worker",
  id: "worker-1",
  activity: "waiting",
  observedAt: 1,
  process: "running",
  isPipe: true,
  isMetered: false,
  questions: 1,
  tokens: null,
  costUsd: null,
  contextTokens: null,
  hostSession: "local_00000000-0000-0000-0000-000000000001",
};

test("only a Desktop session ID can identify where a live intervention awaits an answer", () => {
  const value = { cursor: "boot:1", isReset: false, seats: [seat], tasks: [], events: [] };
  expect<unknown>(readFleetReply(value)).toEqual({ ok: true, value });
  expect(readFleetReply({ ...value, seats: [{ ...seat, hostSession: "bad\nlabel" }] }).ok).toBe(false);
});

test("seat names survive a rename across the roster, tasks, change feed and interventions", () => {
  for (const name of ["a b", "a b", " "]) {
    const value = {
      cursor: "boot:2",
      isReset: false,
      seats: [{ ...seat, seat: name, id: name }],
      tasks: [{ ...verified, seat: name }],
      events: [{ seq: 2, kind: "renamed", id: name, at: 1 }],
      interventions: [{ id: name, seat: name, at: 1, questions: 1, approvals: 0, kind: "observed" }],
    };
    expect<unknown>(readFleetReply(value)).toEqual({ ok: true, value });
    expect(parseFleetRequest({ ...assignment, seat: name }).ok).toBe(true);
    expect(parseFleetRequest({ action: "retry", id: assignment.id, attempt: 1, seat: name }).ok).toBe(true);
    expect(parseFleetRequest({ ...assignment, goal: name }).ok).toBe(false);
    expect(readFleetReply({ task: { ...verified, criteria: name } }).ok).toBe(false);
  }
});

test("a seat reference rejects controls, malformed Unicode and invalid seat paths", () => {
  const tooLong = 65;
  for (const name of ["", "a:b", "a/b", ".", "..", "\u001b", "\u009b", "\ud800", "a".repeat(tooLong)]) {
    expect(parseFleetRequest({ ...assignment, seat: name }).ok).toBe(false);
    expect(readFleetReply({ task: { ...verified, seat: name } }).ok).toBe(false);
  }
});
