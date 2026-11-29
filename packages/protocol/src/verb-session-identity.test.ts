import { expect, test } from "bun:test";
import { VERB_TABLE } from "./verbs.ts";

const SELECTION_LENGTH = 64;
const SELECTION = "a".repeat(SELECTION_LENGTH);

test("session selection arguments reject missing guards and non-file ids", () => {
  expect(VERB_TABLE.sessionInspect.parseArguments({ seat: "builder" }).ok).toBe(true);
  expect(
    VERB_TABLE.sessionBind.parseArguments({ seat: "builder", sessionId: "safe", selection: SELECTION }).ok,
  ).toBe(true);
  expect(
    VERB_TABLE.sessionBind.parseArguments({ seat: "builder", sessionId: "../other", selection: SELECTION })
      .ok,
  ).toBe(false);
  expect(VERB_TABLE.sessionBind.parseArguments({ seat: "builder", sessionId: "safe" }).ok).toBe(false);
  expect(VERB_TABLE.sessionClear.parseArguments({ seat: "builder", selection: "old" }).ok).toBe(false);
});

test("session readers retain candidates and uncertainty while ignoring additive fields", () => {
  const reply = {
    seat: "builder",
    state: "ambiguous",
    reason: "several writable files",
    selection: SELECTION,
    coverage: "scope",
    sessionId: null,
    candidates: [{ sessionId: "safe", path: "/transcript/safe.jsonl", futureField: true }],
    futureField: true,
  };
  expect(VERB_TABLE.sessionInspect.readResult(reply)).toMatchObject({
    ok: true,
    value: { state: "ambiguous", candidates: [{ sessionId: "safe", path: "/transcript/safe.jsonl" }] },
  });
  expect(VERB_TABLE.sessionBind.verbClass).toBe("reserved");
  expect(VERB_TABLE.sessionClear.verbClass).toBe("reserved");
  expect(VERB_TABLE.sessionInspect.verbClass).toBe("ordinary");
  expect(
    VERB_TABLE.sessionInspect.readResult({ ...reply, state: "future-state", coverage: "future-coverage" }),
  ).toMatchObject({ ok: true, value: { state: "unknown", coverage: "unknown" } });
});
