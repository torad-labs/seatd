import { describe, expect, test } from "bun:test";
import type { Principal } from "#kernel/principal.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { TokenRepository } from "./token.repository.ts";

function seatName(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

const builder = seatName("builder-a");
const other = seatName("builder-b");
const host: Principal = { kind: "host" };
const builderSeat: Principal = { kind: "seat", seat: builder };
const otherSeat: Principal = { kind: "seat", seat: other };
const builderAttach: Principal = { kind: "attach", seat: builder, mintId: "0000000000000001" };
const otherAttach: Principal = { kind: "attach", seat: other, mintId: "0000000000000002" };

const EXPIRES_AT = 1_060_000;

function testGrants(create: () => TokenRepository): void {
  test("only expiring grants are consumable; expiry itself belongs to the attach machine", () => {
    const tokens = create();
    tokens.issue("attach-token", { principal: builderAttach, expiresAt: EXPIRES_AT });
    tokens.issue("seat-token", { principal: builderSeat, expiresAt: undefined });
    expect(tokens.consume("never-issued")).toBeUndefined();
    expect(tokens.resolve("attach-token")).toEqual(builderAttach);
    expect(tokens.consume("attach-token")).toEqual(builderAttach);
    expect(tokens.consume("attach-token")).toBeUndefined();
    expect(tokens.resolve("attach-token")).toBeUndefined();
    expect(tokens.consume("seat-token")).toBeUndefined();
    expect(tokens.resolve("seat-token")).toEqual(builderSeat);
  });

  test("rotating a seat grant keeps attaches usable until revocation and leaves peers and host alone", () => {
    const tokens = create();
    tokens.issue("host-token", { principal: host, expiresAt: undefined });
    tokens.issue("first", { principal: builderSeat, expiresAt: undefined });
    tokens.issue("attach-token", { principal: builderAttach, expiresAt: EXPIRES_AT });
    tokens.issue("other-seat-token", { principal: otherSeat, expiresAt: undefined });
    tokens.issue("other-attach-token", { principal: otherAttach, expiresAt: EXPIRES_AT });
    expect(tokens.resolve("")).toBeUndefined();
    expect(tokens.resolve("unknown")).toBeUndefined();
    expect(tokens.resolve("first")).toEqual(builderSeat);
    tokens.issue("seat-token", { principal: builderSeat, expiresAt: undefined });
    expect(tokens.resolve("first")).toBeUndefined();
    expect(tokens.resolve("seat-token")).toEqual(builderSeat);
    expect(tokens.resolve("attach-token")).toEqual(builderAttach);
    expect(tokens.resolve("host-token")).toEqual(host);

    expect(new Set(tokens.revokeSeat(builder))).toEqual(new Set<Principal>([builderSeat, builderAttach]));
    expect(tokens.revokeSeat(builder)).toEqual([]);
    tokens.issue("next", { principal: builderSeat, expiresAt: undefined });
    expect(tokens.resolve("seat-token")).toBeUndefined();
    expect(tokens.resolve("attach-token")).toBeUndefined();
    expect(tokens.resolve("next")).toEqual(builderSeat);
    expect(tokens.resolve("host-token")).toEqual(host);
    expect(tokens.resolve("other-seat-token")).toEqual(otherSeat);
    expect(tokens.resolve("other-attach-token")).toEqual(otherAttach);
  });
}

/**
 * What every `TokenRepository` adapter must do (02-workspace-layout.md, `.contract.ts`). `create`
 * returns a fresh, empty repository. The memory adapter is the only implementation today; a later one
 * runs the same suite.
 */
export function describeTokenRepository(create: () => TokenRepository): void {
  describe("TokenRepository contract", () => {
    testGrants(create);
  });
}
