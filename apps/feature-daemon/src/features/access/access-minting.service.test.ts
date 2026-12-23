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
import { mintFailureOf } from "./access-verbs.handler.ts";

/** The caps' own sizes, which the loops below count up to. */
const PER_SEAT_CAP: number = defaultLimits.outstandingPerSeat;
const PER_REQUESTER_SEAT_CAP: number = defaultLimits.issuancePerRequesterSeatPerWindow;
const SEATS_TO_FILL_THE_GLOBAL_CAP: number = defaultLimits.outstandingGlobal / PER_SEAT_CAP;
const SEATS_TO_FILL_THE_ISSUANCE_WINDOW: number =
  defaultLimits.issuanceGlobalPerWindow / PER_REQUESTER_SEAT_CAP;

/** A budget of three accepted mints. */
const SMALL_ISSUANCE_BUDGET = 3;

/** A shorter lifetime than the legacy's 60 s, which a service given its own limits must honor. */
const SHORT_LIFETIME_MS = 5000;

describe("access service: minting an attach token is journaled and gated", () => {
  test("the host and the seat can mint, but an issued attach grant cannot mint another", () => {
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
    // A grant cannot mint even for its own seat, before any lease limit is reached.
    const refusal = expectErr(access.mintAttachToken(mintCommand({ requester: minted.principal })));
    expect(refusal.kind).toBe("attachRequester");
    expect(mintFailureOf(refusal).code).toBe("PRINCIPAL_DENIED");
    expect(journal.entries).toHaveLength(1);

    const bySeat = expectOk(access.mintAttachToken(mintCommand({ requester: { kind: "seat", seat } })));
    expect(bySeat.principal).toEqual({ kind: "attach", seat, mintId: bySeat.mintId });
    const crossSeat = expectErr(
      access.mintAttachToken(mintCommand({ requester: bySeat.principal, seat: otherSeat })),
    );
    expect(crossSeat.kind).toBe("attachRequester");
    expect(mintFailureOf(crossSeat).code).toBe("PRINCIPAL_DENIED");
    expect(journal.entries.map((entry) => entry.kind)).toEqual([
      "attach_token_minted",
      "attach_token_minted",
    ]);
    expect(journal.entries[1]?.body).toEqual({ principal: `attach:${seat}:${bySeat.mintId}` });
  });

  test("quiescence and a missing seat spend neither journal entries nor the last issuance slot", () => {
    const { access, journal } = createFixture({
      ...defaultLimits,
      issuanceGlobalPerWindow: SMALL_ISSUANCE_BUDGET,
    });
    mintAndPresent(access, mintCommand());
    mintAndPresent(access, mintCommand());
    const before = [...journal.entries];
    expect(expectErr(access.mintAttachToken(mintCommand({ isQuiesced: true }))).kind).toBe("quiesced");
    const refusal = expectErr(access.mintAttachToken(mintCommand({ isSeatLive: false })));
    expect(refusal.kind).toBe("seatNotLive");
    expect(mintFailureOf(refusal)).toEqual({ code: "UNKNOWN_SEAT", reason: `no screen for seat: ${seat}` });
    expect(journal.entries).toEqual(before);
    mintAndPresent(access, mintCommand());
    expect(expectErr(access.mintAttachToken(mintCommand()))).toMatchObject({
      kind: "limitReached",
      limit: "issuanceGlobal",
    });
  });
});

describe("access service: the outstanding-lease caps", () => {
  test("refuses a third outstanding lease for one seat until a lease expires", () => {
    const { access, journal, clock } = createFixture();
    expectOk(access.mintAttachToken(mintCommand()));
    expectOk(access.mintAttachToken(mintCommand()));

    const refusal = expectErr(access.mintAttachToken(mintCommand()));

    expect(refusal).toEqual({
      kind: "limitReached",
      limit: "outstandingPerSeat",
      reason: "MINT_LEASE_EXHAUSTED: 2 outstanding attach leases for seat 'builder-a' (per-seat cap)",
    });
    expect(mintFailureOf(refusal).code).toBe("BACKEND_DENIED");
    expect(journal.entries).toHaveLength(PER_SEAT_CAP);
    clock.advanceBy(defaultLimits.lifetimeMs + 1);
    expect(access.mintAttachToken(mintCommand()).ok).toBe(true);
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

  test("the 30-mint window slides independently for each requester and seat", () => {
    const { access, clock } = createFixture();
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
    clock.advanceBy(defaultLimits.issuanceWindowMs + 1);
    expect(access.mintAttachToken(mintCommand()).ok).toBe(true);
  });
});

describe("access service: what a mint spends", () => {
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
