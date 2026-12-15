import { expect, test } from "bun:test";
import {
  ATTEMPT_EVENT_MAX_BYTES,
  ATTEMPT_EVENT_SCHEMA,
  ATTEMPT_LEASE_MAX_RENEWALS,
  ATTEMPT_KEYS as K,
  validateAttemptEvidenceRecord,
  validateAttemptEvidenceStream,
} from "./attempt-evidence.ts";
import { ATTEMPT_LEASE_MAX_TTL_MS, parseAttemptLease, readAttemptLeaseReply } from "./attempt-leases.ts";
import type { JsonObject } from "./json-value.types.ts";

const THIRD = 3;
const FOURTH = 4;
const FIFTH = 5;
const FRACTION = 1.5;
const UUID_TAIL = 12;
const EPISODE = "abcd0000-0000-4000-8000-000000000001";
const ENV = "abcd0000-0000-4000-8000-000000000002";
const RUN = "abcd0000-0000-4000-8000-000000000003";
const LEASE = "abcd0000-0000-4000-8000-000000000004";
const BINDING = { generation: "seat_1", environmentId: ENV, fence: 1, leaseId: LEASE } as const;
const RESERVE = {
  action: "reserve",
  seat: "demo",
  runId: RUN,
  episodeId: EPISODE,
  environmentId: ENV,
  ttlMs: 1,
} as const;
const RENEW = { ...BINDING, action: "renew", ttlMs: ATTEMPT_LEASE_MAX_TTL_MS } as const;
const EVENTS = { action: "events", episodeId: EPISODE, afterSeq: 0, limit: 256, timeoutMs: 0 } as const;

test("every action is closed to additional fields, even another action's authority", () => {
  for (const args of [
    RESERVE,
    RENEW,
    { ...RENEW, requestId: RUN },
    { ...BINDING, action: "release" },
    { ...BINDING, action: "revoke" },
    { ...BINDING, action: "reset" },
    { action: "close", episodeId: EPISODE },
    { action: "withdraw", episodeId: EPISODE },
    { action: "inspect", episodeId: EPISODE },
    { action: "inspect", environmentId: ENV },
    { action: "events", cursor: 0 },
    EVENTS,
  ] as const) {
    expect(parseAttemptLease(args)).toEqual({ ok: true, value: args });
    expect(parseAttemptLease({ ...args, extra: "not echoed" })).toEqual({
      ok: false,
      error: { code: "MALFORMED", reason: "invalid attempt lease request" },
    });
  }
  expect(parseAttemptLease({ ...RESERVE, generation: "seat_1" }).ok).toBe(false);
});

test("canonical UUIDv4, safe seat generation, fence, TTL and cursor boundaries", () => {
  const tooHigh = Number.MAX_SAFE_INTEGER + 1;
  for (const episodeId of [
    EPISODE.toUpperCase(),
    EPISODE.replace("-4", "-1"),
    EPISODE.replace("-8", "-0"),
    "",
  ]) {
    expect(parseAttemptLease({ ...RESERVE, episodeId }).ok).toBe(false);
  }
  for (const generation of ["seat_01", "seat_0", LEASE, "seat_-1", `seat_${tooHigh}`]) {
    expect(parseAttemptLease({ ...RENEW, generation }).ok).toBe(false);
  }
  for (const ttlMs of [0, -1, FRACTION, "1", ATTEMPT_LEASE_MAX_TTL_MS + 1]) {
    expect(parseAttemptLease({ ...RESERVE, ttlMs }).ok).toBe(false);
    expect(parseAttemptLease({ ...RENEW, ttlMs }).ok).toBe(false);
  }
  for (const fence of [0, -1, FRACTION, tooHigh]) {
    expect(parseAttemptLease({ ...RENEW, fence }).ok).toBe(false);
  }
  for (const invalid of [
    { afterSeq: -1 },
    { limit: 257 },
    { limit: 0 },
    { timeoutMs: 300_001 },
    { cursor: -1 },
  ]) {
    expect(parseAttemptLease({ ...EVENTS, ...invalid }).ok).toBe(false);
  }
  expect(
    parseAttemptLease({
      ...RENEW,
      generation: `seat_${Number.MAX_SAFE_INTEGER}`,
      fence: Number.MAX_SAFE_INTEGER,
    }).ok,
  ).toBe(true);
});

function common(seq: number): JsonObject {
  return {
    schema: ATTEMPT_EVENT_SCHEMA,
    [K.run]: RUN,
    [K.episode]: EPISODE,
    [K.epoch]: ENV,
    [K.event]: `00000000-0000-4000-8000-${String(seq).padStart(UUID_TAIL, "0")}`,
    seq,
  };
}

function event(kind: string, seq: number): JsonObject {
  let reason: string | null = null;
  if (kind === "ended") {
    reason = "expired";
  }
  return {
    ...common(seq),
    kind,
    [K.lease]: LEASE,
    generation: "seat_1",
    [K.environment]: ENV,
    fence: 1,
    [K.expiry]: 0,
    [K.ready]: kind === "reserved" || kind === "reset",
    [K.reason]: reason,
  };
}

function terminal(seq: number): JsonObject {
  return {
    ...common(seq),
    kind: "terminal",
    coverage: "complete",
    [K.last]: seq,
    [K.leases]: 1,
    [K.ends]: 1,
  };
}

test("records require every key, including nulls, and reject private fields and unsafe numbers", () => {
  for (const row of [
    event("reserved", 1),
    event("renewed", 2),
    event("ended", THIRD),
    event("reset", FOURTH),
    terminal(FIFTH),
  ]) {
    expect(validateAttemptEvidenceRecord(row)).toBe(true);
    for (const key of Object.keys(row)) {
      const { [key]: _removed, ...missing } = row;
      expect(validateAttemptEvidenceRecord(missing)).toBe(false);
    }
    expect(validateAttemptEvidenceRecord({ ...row, note: "x".repeat(ATTEMPT_EVENT_MAX_BYTES) })).toBe(false);
  }
  const ended = event("ended", 1);
  for (const change of [
    { [K.ready]: true },
    { [K.reason]: null },
    { [K.expiry]: -1 },
    { seq: 0 },
    { fence: 0 },
  ]) {
    expect(validateAttemptEvidenceRecord({ ...ended, ...change })).toBe(false);
  }
  expect(readAttemptLeaseReply({ producerEpoch: ENV, events: [{ ...ended, raw: "x" }] }).ok).toBe(false);
});

test("a complete stream counts exact replays once, never conflicts, gaps, changed bindings or extra tails", () => {
  const first = event("reserved", 1);
  const last = event("ended", 2);
  const seal = terminal(THIRD);
  expect(validateAttemptEvidenceStream([last, first, first, seal])).toBe(true);
  for (const rows of [
    [],
    [first, last],
    [first, seal],
    [first, { ...last, fence: 2 }, seal],
    [first, { ...last, [K.run]: LEASE }, seal],
    [first, { ...last, [K.epoch]: RUN }, seal],
    [first, { ...last, [K.event]: first.event_id ?? "" }, seal],
    [first, last, { ...last, [K.reason]: "released" }, seal],
    [first, last, { ...seal, [K.last]: 2 }],
    [first, last, { ...seal, [K.ends]: 0 }],
    [first, last, seal, event("reset", FOURTH)],
    [first, last, event("ended", THIRD), terminal(FOURTH)],
    [first, event("reserved", 2), last, seal],
    [first, last, event("renewed", THIRD), terminal(FOURTH)],
    [first, last, event("reset", THIRD), event("reset", FOURTH), terminal(FIFTH)],
  ]) {
    expect(validateAttemptEvidenceStream(rows)).toBe(false);
  }
  const interrupted = { ...terminal(2), coverage: "interrupted", [K.leases]: 0 };
  expect(validateAttemptEvidenceStream([event("ended", 1), interrupted])).toBe(true);
  expect(validateAttemptEvidenceStream([event("ended", 1), { ...interrupted, coverage: "complete" }])).toBe(
    false,
  );
});

test("4096 renewals fit exactly with reserve, end, reset and terminal", () => {
  const n = ATTEMPT_LEASE_MAX_RENEWALS;
  const rows = [
    event("reserved", 1),
    ...Array.from({ length: n }, (_, index) => event("renewed", index + 2)),
  ];
  expect(
    validateAttemptEvidenceStream([
      ...rows,
      event("ended", n + 2),
      event("reset", n + THIRD),
      terminal(n + FOURTH),
    ]),
  ).toBe(true);
  expect(
    validateAttemptEvidenceStream([
      ...rows,
      event("renewed", n + 2),
      event("ended", n + THIRD),
      terminal(n + FOURTH),
    ]),
  ).toBe(false);
});
