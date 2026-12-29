import { expect, test } from "bun:test";
import { other, own } from "#features/access/_authorization-fixtures.ts";
import { spelledAsCalled } from "./target-spelling.policy.ts";
import { needsSeatTarget, seatTextOf, targetOf } from "./verb-targets.policy.ts";

test("only a reply or a stream about the resolved seat takes the call's spelling; another seat's reply and a refusal are unchanged, and so is a rename's new name", () => {
  const alias = { verb: "status", spelling: { seat: own, spelled: other } } as const;
  const reply = { kind: "reply", result: { seat: own, isAlive: true } } as const;
  expect(spelledAsCalled(reply, alias)).toEqual({ kind: "reply", result: { seat: other, isAlive: true } });
  expect(spelledAsCalled(reply, { verb: "status", spelling: undefined })).toEqual({
    kind: "reply",
    result: { seat: own, isAlive: true },
  });
  const unrelated = { kind: "reply", result: { seat: "reviewer" } } as const;
  expect(spelledAsCalled(unrelated, alias)).toEqual({ kind: "reply", result: { seat: "reviewer" } });

  // A renamed stream keeps its seat: only the label its frames carry is the caller's.
  const stream = { kind: "subscribeStream", seat: own, isExitDetailed: false } as const;
  expect(spelledAsCalled(stream, alias)).toEqual({ ...stream, label: other });
  const refused = { kind: "refused", failure: { code: "UNKNOWN_SEAT", reason: "unknown seat: x" } } as const;
  expect(spelledAsCalled(refused, alias)).toEqual(refused);

  // Renamed back to the name it was launched under, by its id: the seat is called that name now.
  const renamed = { kind: "reply", result: { seat: own, from: "reviewer", launchedAs: own } } as const;
  expect(spelledAsCalled(renamed, { ...alias, verb: "seatRename" })).toEqual(renamed);
});

test("target requirements, raw spelling and canonical name agree even for optional screen evidence", () => {
  expect(needsSeatTarget("write")).toBe(true);
  expect(needsSeatTarget("spawn")).toBe(false);
  for (const [verb, args, needed, raw, target] of [
    ["screenState", { provider: "codex", frame: "" }, false, "", undefined],
    ["screenState", { seat: "builder-a" }, true, "builder-a", own],
    ["screenState", { seat: "" }, true, "", undefined],
    ["screenState", { seat: "bad:seat" }, true, "bad:seat", undefined],
    ["kill", { seat: "builder-a" }, true, "builder-a", own],
    ["sendMessage", { seat: "builder-b", text: "hi" }, true, "builder-b", other],
    ["write", {}, true, "", undefined],
    ["write", { seat: "builder:a" }, true, "builder:a", undefined],
    // A proposed name is not an address: spawn must neither resolve nor rewrite it.
    ["spawn", { seat: "builder-a" }, false, "", undefined],
    ["status", {}, true, "", undefined],
    ["status", { seat: 7 }, true, "", undefined],
    ["status", undefined, true, "", undefined],
  ] as const) {
    const label = JSON.stringify({ verb, args });
    expect(needsSeatTarget(verb, args), label).toBe(needed);
    expect(seatTextOf(verb, args), label).toBe(raw);
    expect(targetOf(verb, args), label).toBe(target);
  }
});
