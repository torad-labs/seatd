import { expect, test } from "bun:test";
import { createPlaceGrants } from "./acp-place-grants.service.ts";

/*
 * A grant reaches the launch it was given for or none: it is taken once, for exactly its arguments, only when no
 * other grant waits for them; a call is granted once and never after it ended; a change inside the turn
 * drops what waits and reopens no call; and only the turn's end forgets the calls.
 */

test("the one approval waiting for a launch's arguments is taken once", () => {
  const grants = createPlaceGrants();
  grants.bank({ placeKey: "place", toolUseId: "card-1", callId: "call-1" });

  expect([grants.take("other"), grants.take("place"), grants.take("place")]).toEqual([
    undefined,
    "card-1",
    undefined,
  ]);
});

test("two approvals waiting for the same arguments cannot be told apart, so neither is used", () => {
  const grants = createPlaceGrants();
  grants.bank({ placeKey: "place", toolUseId: "card-1", callId: "call-1" });
  grants.bank({ placeKey: "place", toolUseId: "card-2", callId: "call-2" });

  expect([grants.take("place"), grants.take("place")]).toEqual([undefined, undefined]);
});

test("approvals used one after another each fund their own launch", () => {
  const grants = createPlaceGrants();
  grants.bank({ placeKey: "place", toolUseId: "card-1", callId: "call-1" });
  const first = grants.take("place");
  grants.bank({ placeKey: "place", toolUseId: "card-2", callId: "call-2" });

  expect([first, grants.take("place")]).toEqual(["card-1", "card-2"]);
});

test("a call that ended retires its own unused approval and leaves another call's", () => {
  const grants = createPlaceGrants();
  grants.bank({ placeKey: "place", toolUseId: "card-1", callId: "call-1" });
  grants.bank({ placeKey: "place", toolUseId: "card-2", callId: "call-2" });
  grants.retireCall("call-1");

  expect([grants.take("place"), grants.take("place")]).toEqual(["card-2", undefined]);
});

test("an approval that lands after its call ended banks nothing", () => {
  const grants = createPlaceGrants();
  grants.retireCall("call-1");
  grants.bank({ placeKey: "place", toolUseId: "card-1", callId: "call-1" });

  expect(grants.take("place")).toBeUndefined();
});

test("a call approved twice is granted once, before and after its approval is used", () => {
  const grants = createPlaceGrants();
  grants.bank({ placeKey: "place", toolUseId: "card-1", callId: "call-1" });
  grants.bank({ placeKey: "place", toolUseId: "card-1", callId: "call-1" });
  const first = grants.take("place");
  grants.bank({ placeKey: "place", toolUseId: "card-1", callId: "call-1" });

  expect([first, grants.take("place")]).toEqual(["card-1", undefined]);
});

test("dropping leaves no approval to take and reopens no call that was granted or ended", () => {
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
});

test("the turn's end leaves no approval to take and lets a call be granted again", () => {
  const grants = createPlaceGrants();
  grants.bank({ placeKey: "place", toolUseId: "card-1", callId: "call-1" });
  grants.clear();
  const cleared = grants.take("place");
  grants.bank({ placeKey: "place", toolUseId: "card-2", callId: "call-1" });

  expect([cleared, grants.take("place")]).toEqual([undefined, "card-2"]);
});
