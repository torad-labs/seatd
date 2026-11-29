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

/** Resolving a token to its principal, and what a new issue retires. */
function testResolving(create: () => TokenRepository): void {
  test("resolves a token to the principal it was issued for", () => {
    const tokens = create();
    tokens.issue("host-token", { principal: host, expiresAt: undefined });
    tokens.issue("seat-token", { principal: builderSeat, expiresAt: undefined });

    expect(tokens.resolve("host-token")).toEqual(host);
    expect(tokens.resolve("seat-token")).toEqual(builderSeat);
  });

  test("resolves an unknown or empty token to nobody", () => {
    const tokens = create();
    tokens.issue("host-token", { principal: host, expiresAt: undefined });

    expect(tokens.resolve("other-token")).toBeUndefined();
    expect(tokens.resolve("")).toBeUndefined();
  });

  test("retires a principal's previous token when it is issued a new one", () => {
    const tokens = create();
    tokens.issue("first", { principal: builderSeat, expiresAt: undefined });
    tokens.issue("second", { principal: builderSeat, expiresAt: undefined });

    expect(tokens.resolve("first")).toBeUndefined();
    expect(tokens.resolve("second")).toEqual(builderSeat);
  });
}

/** Spending a single-use grant, and what the repository leaves to the machine. */
function testConsuming(create: () => TokenRepository): void {
  test("consumes a grant that has an expiry exactly once", () => {
    const tokens = create();
    tokens.issue("attach-token", { principal: builderAttach, expiresAt: EXPIRES_AT });

    expect(tokens.consume("attach-token")).toEqual(builderAttach);
    expect(tokens.consume("attach-token")).toBeUndefined();
    expect(tokens.resolve("attach-token")).toBeUndefined();
  });

  test("never consumes a grant without an expiry", () => {
    const tokens = create();
    tokens.issue("seat-token", { principal: builderSeat, expiresAt: undefined });

    expect(tokens.consume("seat-token")).toBeUndefined();
    expect(tokens.resolve("seat-token")).toEqual(builderSeat);
  });

  test("consumes nothing for an unknown token", () => {
    const tokens = create();

    expect(tokens.consume("never-issued")).toBeUndefined();
  });

  test("keeps no clock: a grant past its expiry still resolves, until something drops it", () => {
    const tokens = create();
    tokens.issue("attach-token", { principal: builderAttach, expiresAt: EXPIRES_AT });

    // Expiry is the attach-token machine's call (06-state-machines.md section 7). A repository that
    // judged it here would decide a token's fate behind the machine's back.
    expect(tokens.resolve("attach-token")).toEqual(builderAttach);
  });
}

/** Dropping a seat's grants, and the grants it leaves alone. */
function testRevoking(create: () => TokenRepository): void {
  test("revokes a seat's own grant and every attach grant minted for it", () => {
    const tokens = create();
    tokens.issue("seat-token", { principal: builderSeat, expiresAt: undefined });
    tokens.issue("attach-token", { principal: builderAttach, expiresAt: EXPIRES_AT });

    const revoked = tokens.revokeSeat(builder);

    expect(new Set(revoked)).toEqual(new Set<Principal>([builderSeat, builderAttach]));
    expect(tokens.resolve("seat-token")).toBeUndefined();
    expect(tokens.resolve("attach-token")).toBeUndefined();
  });

  test("leaves another seat's grants and the privileged grants alone", () => {
    const tokens = create();
    tokens.issue("host-token", { principal: host, expiresAt: undefined });
    tokens.issue("seat-token", { principal: builderSeat, expiresAt: undefined });
    tokens.issue("other-seat-token", { principal: otherSeat, expiresAt: undefined });
    tokens.issue("other-attach-token", { principal: otherAttach, expiresAt: EXPIRES_AT });

    expect(tokens.revokeSeat(builder)).toEqual([builderSeat]);
    expect(tokens.resolve("host-token")).toEqual(host);
    expect(tokens.resolve("other-seat-token")).toEqual(otherSeat);
    expect(tokens.resolve("other-attach-token")).toEqual(otherAttach);
  });

  test("revokes nothing for a seat it holds no grant for", () => {
    const tokens = create();
    tokens.issue("host-token", { principal: host, expiresAt: undefined });

    expect(tokens.revokeSeat(builder)).toEqual([]);
  });

  test("takes a fresh grant for a seat whose grants were revoked", () => {
    const tokens = create();
    tokens.issue("first", { principal: builderSeat, expiresAt: undefined });
    tokens.revokeSeat(builder);
    tokens.issue("second", { principal: builderSeat, expiresAt: undefined });

    expect(tokens.resolve("second")).toEqual(builderSeat);
  });
}

/**
 * What every `TokenRepository` adapter must do (02-workspace-layout.md, `.contract.ts`). `create`
 * returns a fresh, empty repository. The memory adapter is the only implementation today; a later one
 * runs the same suite.
 */
export function describeTokenRepository(create: () => TokenRepository): void {
  describe("TokenRepository contract", () => {
    testResolving(create);
    testConsuming(create);
    testRevoking(create);
  });
}
