import { describe, expect, test } from "bun:test";
import type { AddedCapability } from "@seatd/protocol/verb-spec";
import { withOptIns } from "./opt-ins.policy.ts";

/** A capability that adds a reply field a client asks for by `detail`, in the first place after the port's. */
const DETAIL: AddedCapability = { capability: "probe-detail", place: 14, optIn: "detail" };

describe("the arguments a verb is sent with", () => {
  test("only an advertised opt-in adds a default, without mutating the caller's arguments", () => {
    const args = { seat: "builder-a" };
    const hello = { advertised: ["probe-detail"], added: [DETAIL] };
    expect(withOptIns(args, hello)).toEqual({ detail: true, seat: "builder-a" });
    expect(withOptIns(args, { ...hello, advertised: [] })).toEqual({ seat: "builder-a" });
    expect(withOptIns({ detail: false }, hello)).toEqual({ detail: false });
    expect(args).toEqual({ seat: "builder-a" });
    const marker: AddedCapability = { capability: "probe-marker", place: 15, optIn: undefined };
    expect(withOptIns(undefined, { advertised: ["probe-marker"], added: [DETAIL, marker] })).toBeUndefined();
  });
});
