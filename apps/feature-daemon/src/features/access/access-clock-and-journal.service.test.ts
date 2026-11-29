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
  test("the reply's expiry is wall time, while the lease runs on its own deadline", () => {
    const { access, clock } = createFixture();
    clock.stepWall(ONE_HOUR_MS);

    const minted = expectOk(access.mintAttachToken(mintCommand()));

    expect(minted.expiresAt).toBe(startedAt + ONE_HOUR_MS + defaultLimits.lifetimeMs);
  });

  test("a step forward does not expire a lease that has lived a few seconds", () => {
    const { access, clock } = createFixture();
    const minted = expectOk(access.mintAttachToken(mintCommand()));

    clock.advanceBy(FEW_SECONDS_MS);
    clock.stepWall(ONE_HOUR_MS);
    // Any connection attempt sweeps, so a lease the step had expired would be dropped here.
    expectErr(access.authenticate("no-such-token"));

    expect(expectOk(access.authenticate(minted.token)).kind).toBe("attach");
  });

  test("a step back does not keep a lease alive past its lifetime", () => {
    const { access, clock } = createFixture();
    const minted = expectOk(access.mintAttachToken(mintCommand()));

    clock.advanceBy(defaultLimits.lifetimeMs + 1);
    clock.stepWall(-ONE_HOUR_MS);

    expect(expectErr(access.authenticate(minted.token))).toEqual({ kind: "attachTokenExpired" });
  });
});

describe("access service: a wall clock that steps, for the issuance cap", () => {
  test("a step forward does not reopen the issuance cap", () => {
    const { access, clock } = createFixture();
    for (let index = 0; index < FULL_WINDOW; index += 1) {
      mintAndPresent(access, mintCommand());
    }

    clock.stepWall(ONE_HOUR_MS);

    expect(expectErr(access.mintAttachToken(mintCommand())).kind).toBe("limitReached");
  });

  test("a step back does not hold the issuance cap shut past its window", () => {
    const { access, clock } = createFixture();
    for (let index = 0; index < FULL_WINDOW; index += 1) {
      mintAndPresent(access, mintCommand());
    }

    clock.advanceBy(defaultLimits.issuanceWindowMs + 1);
    clock.stepWall(-ONE_HOUR_MS);

    expect(access.mintAttachToken(mintCommand()).ok).toBe(true);
  });
});

describe("access service: a journal that fails while minting", () => {
  test("leaves no lease behind, so the seat's next mints are not refused", () => {
    const { access, journal } = createFixture();
    journal.failAppends();
    expect(() => access.mintAttachToken(mintCommand())).toThrow("SQLITE_BUSY");
    expect(() => access.mintAttachToken(mintCommand())).toThrow("SQLITE_BUSY");
    journal.recover();

    // Two stranded leases would fill the per-seat cap of two and refuse both of these.
    expectOk(access.mintAttachToken(mintCommand()));
    expectOk(access.mintAttachToken(mintCommand()));
  });

  test("issues no token, so nobody can present the one the failed mint drew", () => {
    const { access, ids, journal } = createFixture();
    journal.failAppends();
    expect(() => access.mintAttachToken(mintCommand())).toThrow("SQLITE_BUSY");
    const [stranded] = ids.tokensDrawn();

    expect(expectErr(access.authenticate(stranded ?? ""))).toEqual({ kind: "tokenUnknown" });
  });

  test("spends none of the issuance budget", () => {
    const { access, journal } = createFixture({
      ...defaultLimits,
      issuanceGlobalPerWindow: TINY_ISSUANCE_BUDGET,
    });
    journal.failAppends();
    for (let index = 0; index < FAILED_MINTS; index += 1) {
      expect(() => access.mintAttachToken(mintCommand())).toThrow("SQLITE_BUSY");
    }
    journal.recover();

    mintAndPresent(access, mintCommand());
    mintAndPresent(access, mintCommand());
    expect(expectErr(access.mintAttachToken(mintCommand())).kind).toBe("limitReached");
  });
});
