import { expect, test } from "bun:test";
import { createPlaceGrants } from "./acp-place-grants.service.ts";

/*
 * One approval funds one launch: grants are taken oldest first for exactly their arguments, a call that ends takes its
 * unused grant with it, and a cleared set grants nothing.
 */

test("two approvals for the same arguments are taken one each, oldest first", () => {
  const grants = createPlaceGrants();
  grants.bank({ placeKey: "place", toolUseId: "card-1", callId: "call-1" });
  grants.bank({ placeKey: "place", toolUseId: "card-2", callId: "call-2" });

  expect([grants.take("other"), grants.take("place"), grants.take("place"), grants.take("place")]).toEqual([
    undefined,
    "card-1",
    "card-2",
    undefined,
  ]);
});

test("a call that ended retires only its own unused approval", () => {
  const grants = createPlaceGrants();
  grants.bank({ placeKey: "place", toolUseId: "card-1", callId: "call-1" });
  grants.bank({ placeKey: "place", toolUseId: "card-2", callId: "call-2" });
  grants.retireCall("call-1");

  expect([grants.take("place"), grants.take("place")]).toEqual(["card-2", undefined]);
});

test("clearing leaves no approval to take", () => {
  const grants = createPlaceGrants();
  grants.bank({ placeKey: "place", toolUseId: "card-1", callId: "call-1" });
  grants.clear();

  expect(grants.take("place")).toBeUndefined();
});
