import { expect, test } from "bun:test";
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

test("minting preserves each refusal's reason and distinguishes principal, seat and backend failures", () => {
  expect(mintFailureOf({ kind: "attachRequester", reason: "no" })).toEqual({
    code: "PRINCIPAL_DENIED",
    reason: "no",
  });
  expect(mintFailureOf({ kind: "seatNotLive", reason: "gone" })).toEqual({
    code: "UNKNOWN_SEAT",
    reason: "gone",
  });
  expect(mintFailureOf({ kind: "limitReached", limit: "outstandingPerSeat", reason: "capped" })).toEqual({
    code: "BACKEND_DENIED",
    reason: "capped",
  });
  expect(mintFailureOf({ kind: "quiesced", reason: "closed" })).toEqual({
    code: "BACKEND_DENIED",
    reason: "closed",
  });
});

test("whoami adds the principal kind only on request, without changing its name", async () => {
  const { whoami } = accessVerbs(accessPorts());
  for (const [principal, name, kind] of [
    [{ kind: "seat", seat }, "builder-a", "seat"],
    [host, "host", "host"],
    [gym, "gym", "role"],
  ] as const) {
    const caller = { connectionLost: KEPT_CONNECTION, principal };
    expect(await whoami.run({ ...caller, args: { isKindAsked: false } }), name).toEqual({
      kind: "reply",
      result: { seat: name },
    });
    expect(await whoami.run({ ...caller, args: { isKindAsked: true } }), name).toEqual({
      kind: "reply",
      result: { seat: name, kind },
    });
  }
});
