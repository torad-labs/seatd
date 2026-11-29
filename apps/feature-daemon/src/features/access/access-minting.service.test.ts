import { describe, expect, test } from "bun:test";
import {
  createFixture,
  defaultLimits,
  expectErr,
  expectOk,
  gym,
  journalSeq,
  mintAndPresent,
  mintCommand,
  otherSeat,
  seat,
  seatName,
  startedAt,
} from "./_access-world.ts";

/** The caps' own sizes, which the loops below count up to. */
const PER_SEAT_CAP: number = defaultLimits.outstandingPerSeat;
const PER_REQUESTER_SEAT_CAP: number = defaultLimits.issuancePerRequesterSeatPerWindow;
const SEATS_TO_FILL_THE_GLOBAL_CAP: number = defaultLimits.outstandingGlobal / PER_SEAT_CAP;
const SEATS_TO_FILL_THE_ISSUANCE_WINDOW: number =
  defaultLimits.issuanceGlobalPerWindow / PER_REQUESTER_SEAT_CAP;

/** A budget of three mints, and the refused mints a test spends beside it. */
const SMALL_ISSUANCE_BUDGET = 3;
const REFUSED_MINTS = 5;

/** A shorter lifetime than the legacy's 60 s, which a service given its own limits must honor. */
const SHORT_LIFETIME_MS = 5000;

describe("access service: minting an attach token is journaled and gated", () => {
  test("records the minted principal in the journal", () => {
    const { access, journal } = createFixture();

    const minted = expectOk(access.mintAttachToken(mintCommand()));

    expect(journal.entries).toEqual([
      {
        seq: journalSeq(1),
        at: startedAt,
        kind: "attach_token_minted",
        seat,
        episode: undefined,
        body: { principal: `attach:${seat}:${minted.mintId}` },
      },
    ]);
  });

  test("mints for a seat that asks, as for the host", () => {
    const { access, journal } = createFixture();

    const minted = expectOk(access.mintAttachToken(mintCommand({ requester: { kind: "seat", seat } })));

    expect(minted.principal).toEqual({ kind: "attach", seat, mintId: minted.mintId });
    expect(journal.entries.map((entry) => entry.kind)).toEqual(["attach_token_minted"]);
  });

  test("refuses an attach principal that asks, and writes no journal line", () => {
    const { access, journal } = createFixture();

    const refusal = expectErr(
      access.mintAttachToken(
        mintCommand({ requester: { kind: "attach", seat, mintId: "0000000000000001" } }),
      ),
    );

    expect(refusal.kind).toBe("attachRequester");
    expect(journal.entries).toEqual([]);
  });

  test("refuses a mint while the daemon is quiesced", () => {
    const { access } = createFixture();

    expect(expectErr(access.mintAttachToken(mintCommand({ isQuiesced: true }))).kind).toBe("quiesced");
  });

  test("refuses a mint for a seat that is not live", () => {
    const { access } = createFixture();

    expect(expectErr(access.mintAttachToken(mintCommand({ isSeatLive: false }))).kind).toBe("seatNotLive");
  });
});

describe("access service: the outstanding-lease caps", () => {
  test("refuses a third outstanding lease for one seat", () => {
    const { access, journal } = createFixture();
    expectOk(access.mintAttachToken(mintCommand()));
    expectOk(access.mintAttachToken(mintCommand()));

    const refusal = expectErr(access.mintAttachToken(mintCommand()));

    expect(refusal).toEqual({
      kind: "limitReached",
      limit: "outstandingPerSeat",
      reason: "MINT_LEASE_EXHAUSTED: 2 outstanding attach leases for seat 'builder-a' (per-seat cap)",
    });
    expect(journal.entries).toHaveLength(PER_SEAT_CAP);
  });

  test("refuses a mint past 64 outstanding leases in total", () => {
    const { access } = createFixture();
    for (let index = 0; index < SEATS_TO_FILL_THE_GLOBAL_CAP; index += 1) {
      const sprayed = mintCommand({ seat: seatName(`seat-${index}`) });
      expectOk(access.mintAttachToken(sprayed));
      expectOk(access.mintAttachToken(sprayed));
    }

    const refusal = expectErr(
      access.mintAttachToken(mintCommand({ seat: seatName(`seat-${SEATS_TO_FILL_THE_GLOBAL_CAP}`) })),
    );

    expect(refusal).toEqual({
      kind: "limitReached",
      limit: "outstandingGlobal",
      reason: "MINT_LEASE_EXHAUSTED: 64 outstanding attach leases (global cap)",
    });
  });

  test("an expired lease frees its seat's outstanding capacity", () => {
    const { access, clock } = createFixture();
    expectOk(access.mintAttachToken(mintCommand()));
    expectOk(access.mintAttachToken(mintCommand()));

    clock.advanceBy(defaultLimits.lifetimeMs + 1);

    expect(access.mintAttachToken(mintCommand()).ok).toBe(true);
  });
});

describe("access service: the issuance-rate caps", () => {
  test("refuses a mint past 300 mints in the issuance window, however fast they are spent", () => {
    const { access } = createFixture();
    for (let seatIndex = 0; seatIndex < SEATS_TO_FILL_THE_ISSUANCE_WINDOW; seatIndex += 1) {
      const sprayed = mintCommand({ seat: seatName(`seat-${seatIndex}`) });
      for (let mintIndex = 0; mintIndex < PER_REQUESTER_SEAT_CAP; mintIndex += 1) {
        mintAndPresent(access, sprayed);
      }
    }

    const refusal = expectErr(
      access.mintAttachToken(mintCommand({ seat: seatName(`seat-${SEATS_TO_FILL_THE_ISSUANCE_WINDOW}`) })),
    );

    expect(refusal).toEqual({
      kind: "limitReached",
      limit: "issuanceGlobal",
      reason: "MINT_LEASE_EXHAUSTED: issuance-rate exceeded — 300 mints in the last 60000ms (global rate)",
    });
  });

  test("refuses a mint past 30 mints for one requester and seat, and keys the cap on both", () => {
    const { access } = createFixture();
    for (let index = 0; index < PER_REQUESTER_SEAT_CAP; index += 1) {
      mintAndPresent(access, mintCommand());
    }

    const refusal = expectErr(access.mintAttachToken(mintCommand()));

    expect(refusal).toEqual({
      kind: "limitReached",
      limit: "issuancePerRequesterSeat",
      reason:
        "MINT_LEASE_EXHAUSTED: issuance-rate exceeded — 30 mints in the last 60000ms " +
        "for 'host|builder-a' (per requester+seat rate)",
    });
    // Another requester on that seat, and the same requester on another seat, are other keys.
    expectOk(access.mintAttachToken(mintCommand({ requester: gym })));
    expectOk(access.mintAttachToken(mintCommand({ seat: otherSeat })));
  });
});

describe("access service: what a mint spends", () => {
  test("a refused mint spends none of the issuance budget", () => {
    const { access } = createFixture({ ...defaultLimits, issuanceGlobalPerWindow: SMALL_ISSUANCE_BUDGET });
    mintAndPresent(access, mintCommand());
    mintAndPresent(access, mintCommand());

    for (let index = 0; index < REFUSED_MINTS; index += 1) {
      expectErr(access.mintAttachToken(mintCommand({ isSeatLive: false })));
    }

    // Only the two accepted mints count, so the third is still within the window's budget.
    mintAndPresent(access, mintCommand());
    expect(expectErr(access.mintAttachToken(mintCommand())).kind).toBe("limitReached");
  });

  test("the issuance window slides: mints older than it stop counting", () => {
    const { access, clock } = createFixture();
    for (let index = 0; index < PER_REQUESTER_SEAT_CAP; index += 1) {
      mintAndPresent(access, mintCommand());
    }
    expectErr(access.mintAttachToken(mintCommand()));

    clock.advanceBy(defaultLimits.issuanceWindowMs + 1);

    expect(access.mintAttachToken(mintCommand()).ok).toBe(true);
  });

  test("honors the limits it was given, not the legacy's numbers", () => {
    const { access } = createFixture({
      ...defaultLimits,
      lifetimeMs: SHORT_LIFETIME_MS,
      outstandingPerSeat: 1,
    });

    const minted = expectOk(access.mintAttachToken(mintCommand()));

    expect(minted.expiresAt).toBe(startedAt + SHORT_LIFETIME_MS);
    expect(expectErr(access.mintAttachToken(mintCommand())).kind).toBe("limitReached");
  });
});
