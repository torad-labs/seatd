import { describe, expect, test } from "bun:test";
import {
  createFixture,
  defaultLimits,
  expectErr,
  expectOk,
  FEW_SECONDS_MS,
  mintAndPresent,
  mintCommand,
  ONE_HOUR_MS,
  startedAt,
} from "./_access-world.ts";

/** How many mints a full per-requester window holds. */
const FULL_WINDOW: number = defaultLimits.issuancePerRequesterSeatPerWindow;

/** A budget of two mints, and the failed mints that are tried against it. */
const TINY_ISSUANCE_BUDGET = 2;
const FAILED_MINTS = 3;

describe("access service: a wall clock that steps, for leases", () => {
  test("lease deadlines use wall time, but only elapsed time can expire them across forward and backward jumps", () => {
    const { access, clock } = createFixture();
    clock.stepWall(ONE_HOUR_MS);
    const minted = expectOk(access.mintAttachToken(mintCommand()));
    expect(minted.expiresAt).toBe(startedAt + ONE_HOUR_MS + defaultLimits.lifetimeMs);
    const expiring = expectOk(access.mintAttachToken(mintCommand()));

    clock.advanceBy(FEW_SECONDS_MS);
    clock.stepWall(ONE_HOUR_MS);
    // Any connection attempt sweeps, so a lease the step had expired would be dropped here.
    expectErr(access.authenticate("no-such-token"));

    expect(expectOk(access.authenticate(minted.token)).kind).toBe("attach");

    clock.advanceBy(defaultLimits.lifetimeMs - FEW_SECONDS_MS + 1);
    clock.stepWall(-2 * ONE_HOUR_MS);
    expect(expectErr(access.authenticate(expiring.token))).toEqual({ kind: "attachTokenExpired" });
  });
});

describe("access service: a wall clock that steps, for the issuance cap", () => {
  test("only elapsed time reopens the issuance cap, regardless of wall-clock direction", () => {
    const { access, clock } = createFixture();
    for (let index = 0; index < FULL_WINDOW; index += 1) {
      mintAndPresent(access, mintCommand());
    }

    clock.stepWall(ONE_HOUR_MS);

    expect(expectErr(access.mintAttachToken(mintCommand())).kind).toBe("limitReached");
    clock.advanceBy(defaultLimits.issuanceWindowMs + 1);
    clock.stepWall(-2 * ONE_HOUR_MS);

    expect(access.mintAttachToken(mintCommand()).ok).toBe(true);
  });
});

describe("access service: a journal that fails while minting", () => {
  test("failed appends issue no token, hold no lease and spend no issuance budget", () => {
    const { access, ids, journal } = createFixture({
      ...defaultLimits,
      issuanceGlobalPerWindow: TINY_ISSUANCE_BUDGET,
    });
    journal.failAppends();
    for (let index = 0; index < FAILED_MINTS; index += 1) {
      expect(() => access.mintAttachToken(mintCommand())).toThrow("SQLITE_BUSY");
    }
    journal.recover();
    const stranded = ids.tokensDrawn();
    expect(stranded.length).toBeGreaterThan(0);
    for (const token of stranded) {
      expect(expectErr(access.authenticate(token))).toEqual({ kind: "tokenUnknown" });
    }

    // Both slots must still be available at once, and redeeming them must not refund the rate budget.
    const first = expectOk(access.mintAttachToken(mintCommand()));
    const second = expectOk(access.mintAttachToken(mintCommand()));
    expectOk(access.authenticate(first.token));
    expectOk(access.authenticate(second.token));
    expect(expectErr(access.mintAttachToken(mintCommand()))).toMatchObject({
      kind: "limitReached",
      limit: "issuanceGlobal",
    });
  });
});
