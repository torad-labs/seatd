import { expect, test } from "bun:test";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { DeclarationsFailure } from "./declarations.service.ts";
import { declarationsFailureOf } from "./declarations-verbs.handler.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

const seat = seatNamed("builder-a");

test("a missing declaration is malformed, a collision names the seat and losing it mid-launch is unknown", () => {
  expect(declarationsFailureOf({ kind: "notDeclared" })).toEqual({
    code: "MALFORMED",
    reason: "not declared and no --provider/--work-dir",
  });
  expect(declarationsFailureOf({ kind: "declarationExists", seat })).toEqual({
    code: "DECLARATION_EXISTS",
    reason: "declaration already exists: builder-a",
  });
  expect(declarationsFailureOf({ kind: "seatGone", seat })).toEqual({
    code: "UNKNOWN_SEAT",
    reason: "unknown seat: builder-a",
  });
});

test("launch refusals preserve the cause, and shutdown is not a spawn failure", () => {
  const launches: readonly DeclarationsFailure[] = [
    { kind: "labelTaken", label: "ep-1" },
    { kind: "providerUntrusted", detail: "endpoint must be declared" },
    { kind: "launchFailed", reason: "exec failed" },
    { kind: "shuttingDown" },
  ];
  expect(launches.map(declarationsFailureOf)).toEqual([
    { code: "SPAWN_FAILED", reason: "episode label already in use: ep-1" },
    { code: "SPAWN_FAILED", reason: "endpoint must be declared" },
    { code: "SPAWN_FAILED", reason: "exec failed" },
    { code: "BACKEND_DENIED", reason: "daemon shutting down" },
  ]);
});

test("a declaration's invalid name is malformed input, with the unpaired surrogate located but not echoed", () => {
  expect(
    declarationsFailureOf({ kind: "nameRefused", refusal: { kind: "loneSurrogate", index: 4 } }),
  ).toEqual({
    code: "MALFORMED",
    reason: "seat name holds a lone UTF-16 surrogate at index 4, which a seat's environment cannot carry",
  });
});
