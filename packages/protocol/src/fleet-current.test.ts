import { expect, test } from "bun:test";
import fc from "fast-check";
import {
  FLEET_CURRENT_CAPABILITY,
  FLEET_CURRENT_VERSION,
  type FleetCurrentWork,
  isFleetCurrentWork,
  parseFleetCurrentRequest,
  readFleetCurrentReply,
} from "./fleet-current.ts";
import type { JsonObject } from "./json-value.types.ts";

/** Anything a wire peer could send, as the protocol's own JSON type. */
function jsonOf(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value));
}

const FIELDS = [
  "id",
  "seatId",
  "attempt",
  "revision",
  "updatedAt",
  "goal",
  "criteria",
  "state",
  "pendingCount",
  "failedCount",
  "budgetExhausted",
];
const LONGEST_KEY = 64;
const LONGEST_LABEL = 192;
const current: FleetCurrentWork = {
  id: "build",
  seatId: "seat_7",
  attempt: 2,
  revision: 3,
  updatedAt: 1_797_000_000_000,
  goal: "parser changes",
  criteria: "parser tests",
  state: "working",
  pendingCount: 0,
  failedCount: 0,
  budgetExhausted: false,
};

test("the capability and request name one version, and nothing else is a request", () => {
  expect(FLEET_CURRENT_CAPABILITY).toBe("fleet-current-v1");
  expect(parseFleetCurrentRequest({ version: FLEET_CURRENT_VERSION })).toEqual({
    ok: true,
    value: { version: 1 },
  });
  for (const args of [
    undefined,
    {},
    { version: 0 },
    { version: 2 },
    { version: "1" },
    { version: 1.5 },
    { version: null },
    { version: 1, seat: "other" },
    { version: 1, id: "build" },
    { version: 1, attempt: 1 },
  ]) {
    expect(parseFleetCurrentRequest(args).ok).toBe(false);
  }
});

test("a reply carries exactly the eleven allowlisted fields, rebuilt in contract order", () => {
  const shuffled = jsonOf(Object.fromEntries(Object.entries(current).reverse()));
  const read = readFleetCurrentReply({ version: 1, current: shuffled });
  expect(read).toEqual({ ok: true, value: { version: 1, current } });
  let keys: string[] = [];
  if (read.ok) {
    keys = Object.keys(read.value.current);
  }
  expect(keys).toEqual(FIELDS);
});

test("the failed subset can cover all pending prerequisites at the highest safe revision", () => {
  const row: FleetCurrentWork = {
    ...current,
    state: "pending",
    revision: Number.MAX_SAFE_INTEGER,
    pendingCount: 2,
    failedCount: 2,
  };
  expect(readFleetCurrentReply({ version: 1, current: row })).toEqual({
    ok: true,
    value: { version: 1, current: row },
  });
});

test("each of the four active states reads, and every other task state is refused", () => {
  for (const state of ["pending", "assigned", "working", "blocked"]) {
    expect(isFleetCurrentWork({ ...current, state })).toBe(true);
  }
  for (const state of ["reported", "verified", "failed", "cancelled", "", "WORKING", null, 1]) {
    expect(isFleetCurrentWork({ ...current, state })).toBe(false);
  }
});

test("a reply of another version or with a missing, mistyped or out of range field is refused", () => {
  expect(readFleetCurrentReply({ version: 2, current }).ok).toBe(false);
  expect(readFleetCurrentReply({ current }).ok).toBe(false);
  expect(readFleetCurrentReply({ version: 1 }).ok).toBe(false);
  expect(readFleetCurrentReply({ version: 1, current: null }).ok).toBe(false);
  expect(readFleetCurrentReply({ version: 1, current: [] }).ok).toBe(false);
  expect(readFleetCurrentReply(current).ok).toBe(false);
  for (const name of FIELDS) {
    const { [name]: _removed, ...without } = current;
    expect({ name, ok: readFleetCurrentReply({ version: 1, current: without }).ok }).toEqual({
      name,
      ok: false,
    });
  }
  for (const bad of [
    { id: "" },
    { id: "-lead" },
    { id: "a".repeat(LONGEST_KEY + 1) },
    { seatId: "worker" },
    { seatId: "seat_0" },
    { seatId: "seat_01" },
    { seatId: "seat_7/x" },
    { attempt: 0 },
    { attempt: -1 },
    { attempt: 1.5 },
    { attempt: "1" },
    { revision: 0 },
    { revision: -1 },
    { revision: 1.5 },
    { revision: "1" },
    { revision: Number.MAX_SAFE_INTEGER + 1 },
    { updatedAt: -1 },
    { updatedAt: 1.5 },
    { updatedAt: Number.MAX_SAFE_INTEGER + 1 },
    { goal: "" },
    { goal: "  " },
    { goal: "two\nlines" },
    { goal: "x".repeat(LONGEST_LABEL + 1) },
    { criteria: "bell\u0007" },
    { criteria: 1 },
    { pendingCount: -1 },
    { pendingCount: 0.5 },
    { pendingCount: "0" },
    { failedCount: -1 },
    { failedCount: "0" },
    { pendingCount: 1, failedCount: 0.5 },
    { pendingCount: 1, failedCount: 2 },
    { budgetExhausted: "false" },
    { budgetExhausted: 0 },
    { budgetExhausted: null },
  ]) {
    expect({ bad, ok: readFleetCurrentReply({ version: 1, current: { ...current, ...bad } }).ok }).toEqual({
      bad,
      ok: false,
    });
  }
});

test("no extra metadata of any shape passes, at either level of a reply", () => {
  expect(readFleetCurrentReply({ version: 1, current }).ok).toBe(true);
  fc.assert(
    fc.property(fc.string(), fc.jsonValue(), (name, value) => {
      const extra = jsonOf({ [`x_${name}`]: value });
      expect(readFleetCurrentReply({ version: 1, current: { ...current, ...extra } }).ok).toBe(false);
      expect(readFleetCurrentReply({ version: 1, current, ...extra }).ok).toBe(false);
      expect(isFleetCurrentWork({ ...current, ...extra })).toBe(false);
    }),
  );
});

test("a sibling's identifier or a dependency list is never part of the shape", () => {
  for (const extra of [
    { dependsOn: ["lint"] },
    { pendingOn: ["lint"] },
    { parent: "ship" },
    { seat: "worker" },
    { messageId: "m-1" },
    { artifact: "abc1234" },
    { reason: "waiting" },
    { tokens: 5 },
    { budgetTokens: 10 },
  ]) {
    expect(readFleetCurrentReply({ version: 1, current: { ...current, ...extra } }).ok).toBe(false);
  }
});
