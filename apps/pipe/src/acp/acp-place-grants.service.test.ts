import { expect, test } from "bun:test";
import { createPlaceGrants } from "./acp-place-grants.service.ts";

/*
 * A grant reaches the launch it was given for or none: it is taken once, for exactly its arguments, only when no
 * other grant waits for them; a call is granted once and never after it ended; a change inside the turn
 * drops what waits and reopens no call; and only the turn's end forgets the calls.
 */

test("only the exact grant is consumed once, even across duplicate approvals and a later launch", () => {
  const grants = createPlaceGrants();
  const first = { placeKey: "place", toolUseId: "card-1", callId: "call-1" };
  grants.bank(first);
  grants.bank(first);
  expect([grants.take("other"), grants.take("place"), grants.take("place")]).toEqual([
    undefined,
    "card-1",
    undefined,
  ]);
  grants.bank(first);
  expect(grants.take("place")).toBeUndefined();
  grants.bank({ placeKey: "place", toolUseId: "card-2", callId: "call-2" });
  expect(grants.take("place")).toBe("card-2");
});

test("only a single live approval for the same arguments identifies a launch", () => {
  for (const [ended, expected] of [
    [undefined, undefined],
    ["call-1", "card-2"],
    ["call-2", "card-1"],
  ] as const) {
    const grants = createPlaceGrants();
    grants.retireCall("early");
    grants.bank({ placeKey: "place", toolUseId: "late", callId: "early" });
    expect(grants.take("place")).toBeUndefined();
    grants.bank({ placeKey: "place", toolUseId: "card-1", callId: "call-1" });
    grants.bank({ placeKey: "place", toolUseId: "card-2", callId: "call-2" });
    if (ended !== undefined) {
      grants.retireCall(ended);
    }
    expect([grants.take("place"), grants.take("place")], ended ?? "both live").toEqual([expected, undefined]);
  }
});

test("a policy change drops grants but only turn end lets a closed call be granted again", () => {
  const grants = createPlaceGrants();
  grants.bank({ placeKey: "place", toolUseId: "card-1", callId: "granted" });
  grants.retireCall("ended");
  grants.drop();
  const dropped = grants.take("place");
  grants.bank({ placeKey: "granted again", toolUseId: "card-2", callId: "granted" });
  grants.bank({ placeKey: "ended", toolUseId: "card-3", callId: "ended" });

  expect([dropped, grants.take("granted again"), grants.take("ended")]).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  grants.bank({ placeKey: "place", toolUseId: "card-1", callId: "call-1" });
  grants.clear();
  const cleared = grants.take("place");
  grants.bank({ placeKey: "place", toolUseId: "card-2", callId: "call-1" });

  expect([cleared, grants.take("place")]).toEqual([undefined, "card-2"]);
});
