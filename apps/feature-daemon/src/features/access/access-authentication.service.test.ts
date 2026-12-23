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
  test("without configured roles only the host receives a grant", () => {
    const { access, clientTokens } = createFixture();
    expectOk(access.publishClientTokens());
    expect(clientTokens.writtenOrder()).toEqual(["host"]);
    const token = clientTokens.stored(host) ?? "";
    expect(access.identify(token)).toBeUndefined();
    expect(expectOk(access.authenticate(token))).toEqual(host);
  });

  test("a failed write leaves no host grant behind", () => {
    const { access, clientTokens, ids } = createFixture();
    const path = parseAbsolutePath("/home/user/.torad/host.token");
    clientTokens.refuseWrites({
      step: "rename",
      path: expectOk(path),
      reason: "EACCES: permission denied",
    });

    const failure = expectErr(access.publishClientTokens());

    expect(failure.step).toBe("rename");
    expect(clientTokens.stored(host)).toBeUndefined();
    const [refused] = ids.tokensDrawn();
    expect(refused).toBeDefined();
    expect(expectErr(access.authenticate(refused ?? ""))).toEqual({ kind: "tokenUnknown" });
  });
});

describe("access service: the roles' tokens", () => {
  test("publishing in host-first configured order rotates every grant, including all roles", () => {
    const { access, clientTokens } = createFixture(defaultLimits, ["orchestrator", "gym"]);

    expectOk(access.publishClientTokens());

    expect(clientTokens.writtenOrder()).toEqual(["host", "orchestrator", "gym"]);
    const gymToken = clientTokens.stored(gym) ?? "";
    const orchestratorToken = clientTokens.stored(roleOf("orchestrator")) ?? "";
    const hostToken = clientTokens.stored(host);
    expect(hostToken).toBeDefined();
    expect(access.identify(hostToken ?? "")).toBeUndefined();
    expect(expectOk(access.authenticate(hostToken ?? ""))).toEqual(host);
    const issued = [hostToken ?? "", gymToken, orchestratorToken];
    expect(access.identify(gymToken)).toBeUndefined();
    expect(new Set(issued).size).toBe(issued.length);
    // A role's grant, like the host's, is not spent by being presented.
    expect(expectOk(access.authenticate(gymToken))).toEqual(gym);
    expect(expectOk(access.authenticate(gymToken))).toEqual(gym);
    expect(expectOk(access.authenticate(orchestratorToken))).toEqual(roleOf("orchestrator"));
    expectOk(access.publishClientTokens());
    for (const token of issued) {
      expect(expectErr(access.authenticate(token))).toEqual({ kind: "tokenUnknown" });
    }
    expect(expectOk(access.authenticate(clientTokens.stored(host) ?? ""))).toEqual(host);
    expect(expectOk(access.authenticate(clientTokens.stored(gym) ?? ""))).toEqual(gym);
    expect(expectOk(access.authenticate(clientTokens.stored(roleOf("orchestrator")) ?? ""))).toEqual(
      roleOf("orchestrator"),
    );
    expect(issued).not.toContain(clientTokens.stored(gym));
  });

  test("a role whose file cannot be written is not issued, and the roles after it are not written", () => {
    const { access, clientTokens, ids } = createFixture(defaultLimits, ["gym", "orchestrator"]);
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
    expect(expectOk(access.authenticate(clientTokens.stored(host) ?? ""))).toEqual(host);
    const refused = ids.tokensDrawn().at(-1);
    expect(expectErr(access.authenticate(refused ?? ""))).toEqual({ kind: "tokenUnknown" });
  });
});

describe("access service: seat and attach tokens", () => {
  test("at the deadline an attach token works exactly once, leaving the seat's standing grant intact", () => {
    const { access, clock } = createFixture();
    const token = access.mintSeatToken(seat);
    expect(token).toHaveLength(TOKEN_LENGTH);
    expect(expectOk(access.authenticate(token))).toEqual({ kind: "seat", seat });
    const minted = expectOk(access.mintAttachToken(mintCommand()));

    const unused = expectOk(access.mintAttachToken(mintCommand()));
    expect(minted.expiresAt).toBe(startedAt + defaultLimits.lifetimeMs);
    clock.advanceBy(defaultLimits.lifetimeMs);
    expect(access.identify(minted.token)).toBeUndefined();
    expect(expectOk(access.authenticate(minted.token))).toEqual({
      kind: "attach",
      seat,
      mintId: minted.mintId,
    });
    expect(expectErr(access.authenticate(minted.token))).toEqual({ kind: "tokenUnknown" });
    expect(expectOk(access.authenticate(token))).toEqual({ kind: "seat", seat });
    clock.advanceBy(1);
    expect(expectErr(access.authenticate(unused.token))).toEqual({ kind: "attachTokenExpired" });
  });

  test("identify cannot spend a token, but an unknown connection purges expired leases", () => {
    const { access, clock } = createFixture();
    access.mintSeatToken(seat);
    const expiring = expectOk(access.mintAttachToken(mintCommand()));
    expect(access.identify("")).toBeUndefined();
    expect(access.identify("f".repeat(TOKEN_LENGTH))).toBeUndefined();
    clock.advanceBy(defaultLimits.lifetimeMs + 1);
    expect(expectErr(access.authenticate("deadbeef"))).toEqual({ kind: "tokenUnknown" });
    expect(expectErr(access.authenticate(expiring.token))).toEqual({ kind: "tokenUnknown" });
    expect(expectErr(access.authenticate(""))).toEqual({ kind: "tokenEmpty" });
  });
});
