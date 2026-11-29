import { describe, expect, test } from "bun:test";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import {
  createFixture,
  defaultLimits,
  expectErr,
  expectOk,
  gym,
  host,
  mintCommand,
  roleOf,
  seat,
  startedAt,
  TOKEN_LENGTH,
} from "./_access-world.ts";

describe("access service: the host's token", () => {
  test("the host token authenticates as host once it has been written", () => {
    const { access, clientTokens } = createFixture();

    expectOk(access.publishClientTokens());
    const token = clientTokens.stored(host);

    expect(token).toBeDefined();
    expect(clientTokens.writtenOrder()).toEqual(["host"]);
    expect(expectOk(access.authenticate(token ?? ""))).toEqual(host);
  });

  test("a failed write leaves no host grant behind", () => {
    const { access, clientTokens } = createFixture();
    const path = parseAbsolutePath("/home/user/.torad/host.token");
    clientTokens.refuseWrites({
      step: "rename",
      path: expectOk(path),
      reason: "EACCES: permission denied",
    });

    const failure = expectErr(access.publishClientTokens());

    expect(failure.step).toBe("rename");
    expect(clientTokens.stored(host)).toBeUndefined();
  });
});

describe("access service: the roles' tokens", () => {
  test("each configured role's token is written after the host's, in configured order, and authenticates as that role", () => {
    const { access, clientTokens } = createFixture(defaultLimits, ["orchestrator", "gym"]);

    expectOk(access.publishClientTokens());

    expect(clientTokens.writtenOrder()).toEqual(["host", "orchestrator", "gym"]);
    const gymToken = clientTokens.stored(gym) ?? "";
    const orchestratorToken = clientTokens.stored(roleOf("orchestrator")) ?? "";
    const issued = [clientTokens.stored(host), gymToken, orchestratorToken];
    expect(new Set(issued).size).toBe(issued.length);
    // A role's grant, like the host's, is not spent by being presented.
    expect(expectOk(access.authenticate(gymToken))).toEqual(gym);
    expect(expectOk(access.authenticate(gymToken))).toEqual(gym);
    expect(expectOk(access.authenticate(orchestratorToken))).toEqual(roleOf("orchestrator"));
  });

  test("publishing again rotates every client's token, and the previous ones resolve to nothing", () => {
    const { access, clientTokens } = createFixture(defaultLimits, ["gym"]);
    expectOk(access.publishClientTokens());
    const previous = [clientTokens.stored(host) ?? "", clientTokens.stored(gym) ?? ""];

    expectOk(access.publishClientTokens());

    for (const token of previous) {
      expect(expectErr(access.authenticate(token))).toEqual({ kind: "tokenUnknown" });
    }
    expect(expectOk(access.authenticate(clientTokens.stored(host) ?? ""))).toEqual(host);
    expect(expectOk(access.authenticate(clientTokens.stored(gym) ?? ""))).toEqual(gym);
    expect(previous).not.toContain(clientTokens.stored(gym));
  });

  test("a role whose file cannot be written is not issued, and the roles after it are not written", () => {
    const { access, clientTokens } = createFixture(defaultLimits, ["gym", "orchestrator"]);
    clientTokens.refuseWrites(
      {
        step: "writeTemp",
        path: expectOk(parseAbsolutePath("/home/user/.torad/gym.token")),
        reason: "EISDIR: illegal operation on a directory",
      },
      gym,
    );

    const failure = expectErr(access.publishClientTokens());

    expect<string>(failure.path).toBe("/home/user/.torad/gym.token");
    expect(clientTokens.writtenOrder()).toEqual(["host"]);
    expect(clientTokens.stored(gym)).toBeUndefined();
    expect(clientTokens.stored(roleOf("orchestrator"))).toBeUndefined();
  });
});

describe("access service: seat and attach tokens", () => {
  test("a seat token authenticates as its seat, as often as it is presented", () => {
    const { access } = createFixture();

    const token = access.mintSeatToken(seat);

    expect(token).toHaveLength(TOKEN_LENGTH);
    expect(expectOk(access.authenticate(token))).toEqual({ kind: "seat", seat });
    expect(expectOk(access.authenticate(token))).toEqual({ kind: "seat", seat });
  });

  test("a minted attach token authenticates as the principal it was minted for", () => {
    const { access } = createFixture();

    const minted = expectOk(access.mintAttachToken(mintCommand()));

    expect(minted.expiresAt).toBe(startedAt + defaultLimits.lifetimeMs);
    expect(expectOk(access.authenticate(minted.token))).toEqual({
      kind: "attach",
      seat,
      mintId: minted.mintId,
    });
  });

  test("an attach token authenticates one connection: the second presentation is refused", () => {
    const { access } = createFixture();
    const minted = expectOk(access.mintAttachToken(mintCommand()));

    expectOk(access.authenticate(minted.token));

    expect(expectErr(access.authenticate(minted.token))).toEqual({ kind: "tokenUnknown" });
  });

  test("an unknown or empty token authenticates as nobody", () => {
    const { access } = createFixture();
    access.mintSeatToken(seat);

    expect(expectErr(access.authenticate("deadbeef"))).toEqual({ kind: "tokenUnknown" });
    expect(expectErr(access.authenticate(""))).toEqual({ kind: "tokenEmpty" });
  });
});

describe("access service: an attach token's lifetime", () => {
  test("an attach token is live up to the instant it expires", () => {
    const { access, clock } = createFixture();
    const minted = expectOk(access.mintAttachToken(mintCommand()));

    clock.advanceBy(defaultLimits.lifetimeMs);

    expect(expectOk(access.authenticate(minted.token)).kind).toBe("attach");
  });

  test("an attach token presented after its lifetime is refused", () => {
    const { access, clock } = createFixture();
    const minted = expectOk(access.mintAttachToken(mintCommand()));

    clock.advanceBy(defaultLimits.lifetimeMs + 1);

    expect(expectErr(access.authenticate(minted.token))).toEqual({ kind: "attachTokenExpired" });
  });

  test("an expired attach token is purged by the next connection attempt", () => {
    const { access, clock } = createFixture();
    const expiring = expectOk(access.mintAttachToken(mintCommand()));
    clock.advanceBy(defaultLimits.lifetimeMs + 1);

    // Any connection attempt sweeps, so the expired lease is gone before it is ever presented.
    expectErr(access.authenticate("no-such-token"));

    expect(expectErr(access.authenticate(expiring.token))).toEqual({ kind: "tokenUnknown" });
  });
});
