import { describe, expect, test } from "bun:test";
import type { AddedCapability } from "@seatd/protocol/verb-spec";
import { withOptIns } from "./opt-ins.policy.ts";

/** A capability that adds a reply field a client asks for by `detail`, in the first place after the port's. */
const DETAIL: AddedCapability = { capability: "probe-detail", place: 14, optIn: "detail" };
/** A capability that marks an argument a caller sends of its own accord, so it asks for nothing. */
const MARKER: AddedCapability = { capability: "probe-marker", place: 15, optIn: undefined };

describe("the arguments a verb is sent with", () => {
  test("ask for what a capability the hello lists adds, beside the caller's own", () => {
    expect(withOptIns({ seat: "builder-a" }, { advertised: ["probe-detail"], added: [DETAIL] })).toEqual({
      detail: true,
      seat: "builder-a",
    });
    expect(withOptIns(undefined, { advertised: ["probe-detail"], added: [DETAIL] })).toEqual({
      detail: true,
    });
  });

  test("are the caller's own when the hello lacks the capability, so an older daemon is sent nothing new", () => {
    const args = { seat: "builder-a" };
    expect(withOptIns(args, { advertised: [], added: [DETAIL] })).toBe(args);
    expect(withOptIns(undefined, { advertised: ["probe-marker"], added: [DETAIL] })).toBeUndefined();
  });

  test("keep what the caller set itself, a refusal of the opt-in included", () => {
    expect(withOptIns({ detail: false }, { advertised: ["probe-detail"], added: [DETAIL] })).toEqual({
      detail: false,
    });
  });

  test("ask for nothing a capability with no opt-in marks, or a verb that adds no capability", () => {
    expect(withOptIns(undefined, { advertised: ["probe-marker"], added: [MARKER] })).toBeUndefined();
    expect(withOptIns(undefined, { advertised: ["probe-detail"], added: [] })).toBeUndefined();
  });
});
