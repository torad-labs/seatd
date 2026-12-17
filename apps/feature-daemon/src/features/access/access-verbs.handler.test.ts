import { describe, expect, test } from "bun:test";
import type { SeatName } from "#kernel/seat-name.ts";
import { createFixture, gym, host, seat } from "./_access-world.ts";
import { type AccessVerbPorts, accessVerbs, mintFailureOf } from "./access-verbs.handler.ts";

/** The connection every call here comes on, which the test never drops. */
const KEPT_CONNECTION: AbortSignal = new AbortController().signal;

/** The block over a real access service, with every seat live, called by its own name, and the daemon open. */
function accessPorts(): AccessVerbPorts {
  return {
    access: createFixture().access,
    seats: { isAttachable: () => true, nameOf: (named: SeatName): SeatName => named },
    daemon: { isQuiesced: () => false },
  };
}

describe("mint refusals", () => {
  test("a mint by an attach principal is a principal denial", () => {
    expect(mintFailureOf({ kind: "attachRequester", reason: "no" }).code).toBe("PRINCIPAL_DENIED");
  });
  test("a mint for a dead seat is an unknown seat", () => {
    expect(mintFailureOf({ kind: "seatNotLive", reason: "gone" })).toEqual({
      code: "UNKNOWN_SEAT",
      reason: "gone",
    });
  });
  test("a mint over the limit is a backend denial", () => {
    expect(mintFailureOf({ kind: "limitReached", limit: "outstandingPerSeat", reason: "capped" }).code).toBe(
      "BACKEND_DENIED",
    );
  });
});

describe("whoami (19-contracts.md section 4.1)", () => {
  const { whoami } = accessVerbs(accessPorts());

  test("answers the seat field alone when the call does not ask for the kind, as protocol 1 did", async () => {
    expect(
      await whoami.run({
        connectionLost: KEPT_CONNECTION,
        principal: { kind: "seat", seat },
        args: { isKindAsked: false },
      }),
    ).toEqual({
      kind: "reply",
      result: { seat: "builder-a" },
    });
    expect(
      await whoami.run({ connectionLost: KEPT_CONNECTION, principal: host, args: { isKindAsked: false } }),
    ).toEqual({
      kind: "reply",
      result: { seat: "host" },
    });
  });

  test("names the caller's kind after its seat field when asked", async () => {
    const asked = { isKindAsked: true };
    expect(
      await whoami.run({ connectionLost: KEPT_CONNECTION, principal: { kind: "seat", seat }, args: asked }),
    ).toEqual({
      kind: "reply",
      result: { seat: "builder-a", kind: "seat" },
    });
    expect(await whoami.run({ connectionLost: KEPT_CONNECTION, principal: host, args: asked })).toEqual({
      kind: "reply",
      result: { seat: "host", kind: "host" },
    });
    expect(await whoami.run({ connectionLost: KEPT_CONNECTION, principal: gym, args: asked })).toEqual({
      kind: "reply",
      result: { seat: "gym", kind: "role" },
    });
  });
});
