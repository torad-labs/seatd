import { describe, expect, test } from "bun:test";
import {
  createFixture,
  expectErr,
  expectOk,
  host,
  mintAndPresent,
  mintCommand,
  otherSeat,
  seat,
} from "./_access-world.ts";
import { OPEN } from "./_authorization-fixtures.ts";

describe("access service: revoking a seat's credentials", () => {
  test("on exit, unspent tokens are purged but neither they nor released sessions need disconnecting", () => {
    const { access } = createFixture();
    const released = mintAndPresent(access, mintCommand());
    access.releaseSession(released.principal);
    const outstanding = expectOk(access.mintAttachToken(mintCommand()));

    expect(access.revokeSeat(seat)).toEqual([]);

    expect(expectErr(access.authenticate(outstanding.token))).toEqual({ kind: "tokenUnknown" });
  });

  test("retires only this seat's token and live attach, leaving its peer's credentials usable", () => {
    const { access } = createFixture();
    const kept = access.mintSeatToken(otherSeat);
    const keptAttach = expectOk(access.mintAttachToken(mintCommand({ seat: otherSeat })));
    const minted = mintAndPresent(access, mintCommand());
    const token = access.mintSeatToken(seat);

    expect(access.revokeSeat(seat)).toEqual([
      { kind: "attach", seat, mintId: minted.mintId },
      { kind: "seat", seat },
    ]);

    expect(expectErr(access.authenticate(token))).toEqual({ kind: "tokenUnknown" });
    expect(access.identify(token)).toBeUndefined();
    expect(expectOk(access.authenticate(kept))).toEqual({ kind: "seat", seat: otherSeat });
    expect(expectOk(access.authenticate(keptAttach.token))).toEqual({
      kind: "attach",
      seat: otherSeat,
      mintId: keptAttach.mintId,
    });
  });

  test("releasing a seat session keeps its grant valid until replaced by the next generation", () => {
    const { access, logger } = createFixture();
    const token = access.mintSeatToken(seat);
    expect(access.identify("")).toBeUndefined();
    expect(access.identify(token)).toBe(seat);
    access.releaseSession({ kind: "seat", seat });
    expect(access.identify(token)).toBe(seat);

    expect(expectOk(access.authenticate(token))).toEqual({ kind: "seat", seat });
    expect(logger.warnings()).toEqual([]);
    const live = access.mintSeatToken(seat);
    expect(access.identify(token)).toBeUndefined();
    expect(expectErr(access.authenticate(token))).toEqual({ kind: "tokenUnknown" });
    expect(access.identify(live)).toBe(seat);
    expect(expectOk(access.authenticate(live))).toEqual({ kind: "seat", seat });
    expect(access.revokeSeat(seat)).toEqual([{ kind: "seat", seat }]);
  });
});

describe("access service: authorization", () => {
  test("spawn is open to the host and seats but not to an attach token on its own seat", () => {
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
