import { describe, expect, test } from "bun:test";
import {
  createFixture,
  defaultLimits,
  expectErr,
  expectOk,
  gym,
  host,
  mintAndPresent,
  mintCommand,
  otherSeat,
  seat,
  TOKEN_LENGTH,
} from "./_access-world.ts";
import { OPEN } from "./_authorization-fixtures.ts";

describe("access service: revoking a seat's credentials", () => {
  test("retires the seat's own token", () => {
    const { access } = createFixture();
    const token = access.mintSeatToken(seat);

    expect(access.revokeSeat(seat)).toEqual([{ kind: "seat", seat }]);

    expect(expectErr(access.authenticate(token))).toEqual({ kind: "tokenUnknown" });
  });

  test("purges the seat's outstanding attach tokens on its exit", () => {
    const { access } = createFixture();
    const outstanding = expectOk(access.mintAttachToken(mintCommand()));

    // No connection was ever opened for it, so nothing is closed, only purged.
    expect(access.revokeSeat(seat)).toEqual([]);

    expect(expectErr(access.authenticate(outstanding.token))).toEqual({ kind: "tokenUnknown" });
  });

  test("names the seat's live attach session so the server can close it", () => {
    const { access } = createFixture();
    const minted = mintAndPresent(access, mintCommand());
    const token = access.mintSeatToken(seat);

    expect(access.revokeSeat(seat)).toEqual([
      { kind: "attach", seat, mintId: minted.mintId },
      { kind: "seat", seat },
    ]);

    expect(expectErr(access.authenticate(token))).toEqual({ kind: "tokenUnknown" });
  });
});

describe("access service: what revoking leaves alone", () => {
  test("leaves another seat's credentials alone", () => {
    const { access } = createFixture();
    const kept = access.mintSeatToken(otherSeat);
    const keptAttach = expectOk(access.mintAttachToken(mintCommand({ seat: otherSeat })));
    access.mintSeatToken(seat);
    mintAndPresent(access, mintCommand());

    access.revokeSeat(seat);

    expect(expectOk(access.authenticate(kept))).toEqual({ kind: "seat", seat: otherSeat });
    expect(expectOk(access.authenticate(keptAttach.token)).kind).toBe("attach");
  });

  test("a released session is not named again when the seat later exits", () => {
    const { access } = createFixture();
    const minted = mintAndPresent(access, mintCommand());

    access.releaseSession({ kind: "attach", seat, mintId: minted.mintId });

    expect(access.revokeSeat(seat)).toEqual([]);
  });

  test("releasing anything but an attach session is a no-op", () => {
    const { access, logger } = createFixture();
    const token = access.mintSeatToken(seat);

    access.releaseSession({ kind: "seat", seat });

    expect(expectOk(access.authenticate(token))).toEqual({ kind: "seat", seat });
    expect(logger.warnings()).toEqual([]);
  });
});

describe("access service: identifying a token", () => {
  test("a live seat's token names its seat, as often as it is asked", () => {
    const { access } = createFixture();
    const token = access.mintSeatToken(seat);

    expect(access.identify(token)).toBe(seat);
    expect(access.identify(token)).toBe(seat);
    expect(expectOk(access.authenticate(token))).toEqual({ kind: "seat", seat });
  });

  test("a seat token revoked at its process's exit names nothing", () => {
    const { access } = createFixture();
    const token = access.mintSeatToken(seat);

    access.revokeSeat(seat);

    expect(access.identify(token)).toBeUndefined();
  });

  test("a respawn's new token names the seat, and the dead generation's names nothing", () => {
    const { access } = createFixture();
    const dead = access.mintSeatToken(seat);
    const live = access.mintSeatToken(seat);

    expect(access.identify(dead)).toBeUndefined();
    expect(access.identify(live)).toBe(seat);
  });

  test("the host's, a role's, an empty and an unknown token name no seat", () => {
    const { access, clientTokens } = createFixture(defaultLimits, ["gym"]);
    expectOk(access.publishClientTokens());

    for (const token of [clientTokens.stored(host), clientTokens.stored(gym), "", "f".repeat(TOKEN_LENGTH)]) {
      expect(access.identify(token ?? "")).toBeUndefined();
    }
  });

  test("an attach token names no seat, and asking does not spend it", () => {
    const { access } = createFixture();
    const minted = expectOk(access.mintAttachToken(mintCommand()));

    expect(access.identify(minted.token)).toBeUndefined();

    expect(expectOk(access.authenticate(minted.token))).toEqual({
      kind: "attach",
      seat,
      mintId: minted.mintId,
    });
  });
});

describe("access service: authorization", () => {
  test("answers through the policy", () => {
    const { access } = createFixture();

    expect(access.authorize({ principal: host, verb: "spawn", access: OPEN, target: seat }).kind).toBe(
      "allowed",
    );
    expect(
      access.authorize({
        principal: { kind: "seat", seat },
        verb: "spawn",
        access: OPEN,
        target: seat,
      }),
    ).toEqual({ kind: "allowed", reason: `seat:${seat} principal is unrestricted` });
    expect(
      access.authorize({
        principal: { kind: "attach", seat, mintId: "0000000000000001" },
        verb: "spawn",
        access: OPEN,
        target: seat,
      }),
    ).toEqual({
      kind: "denied",
      denial: "outsideAttachVerbs",
      reason: "attach: principal is seat-scoped interactive — spawn is outside its verb set",
    });
  });
});
