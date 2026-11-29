import { createSeatdClient } from "@seatd/client/seatd-client";
import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { createCleanups } from "./_cleanups.ts";
import { bootDaemon, connectRaw, drive, makeHome, refusalOf, unwrap } from "./_harness.ts";

/**
 * The daemon over a real socket with sim seats (14-build-order.md, phase 6): the handshake, every
 * verb, each error code, the lease refusal, and recovery after a crash. Each test boots its own
 * daemon on its own home, so nothing leaks between them. This file holds who may connect: the
 * handshake, the configured roles, identify, and the detailed subscribe.
 */

/** A token is 32 random bytes as hex. */
const TOKEN_HEX_LENGTH = 64;
/** A token file is read and written by its owner alone. */
const OWNER_ONLY_MODE = 0o600;
const PERMISSION_BITS = 0o777;

const cleanups = createCleanups();

afterEach(cleanups.runAll);

async function modeOf(path: string): Promise<number> {
  return (await Bun.file(path).stat()).mode & PERMISSION_BITS;
}

describe("handshake", () => {
  test("the hello names the protocol and its capabilities", async () => {
    const daemon = await cleanups.startDaemon();
    expect(daemon.host.hello.isAuthenticated).toBe(true);
    expect(daemon.host.hello.protocolVersion).toBe(1);
    expect(daemon.host.hello.capabilities.length).toBeGreaterThan(0);
    expect(daemon.host.hello.writeEncodings).toContain("base64");
    expect(daemon.host.isOpen).toBe(true);
  });

  test("a wrong token is refused with PRINCIPAL_DENIED", async () => {
    const daemon = await cleanups.startDaemon();
    const refused = await createSeatdClient({
      socketPath: daemon.root.config.socketPath,
      token: "0".repeat(TOKEN_HEX_LENGTH),
    });
    expect(refusalOf(refused).error).toBe("PRINCIPAL_DENIED");
  });
});

describe("configured roles", () => {
  test("each role gets an owner-only token file at each start, which connects as the role over many connections, and a restart rotates it", async () => {
    const home = await makeHome();
    cleanups.add(home.remove);
    const first = await bootDaemon(home, { roles: ["gym", "orchestrator"] });
    const gymToken = await first.root.readRoleToken("gym");
    const orchestratorToken = await first.root.readRoleToken("orchestrator");
    const tokenFiles = ["host.token", "gym.token", "orchestrator.token"];
    const modes = await Promise.all(tokenFiles.map((name) => modeOf(`${home.rootDir}/${name}`)));
    expect(modes).toEqual(tokenFiles.map(() => OWNER_ONLY_MODE));
    const tokens = [first.hostToken, gymToken, orchestratorToken];
    expect(new Set(tokens).size).toBe(tokens.length);

    const gyms = [await first.connect(gymToken), await first.connect(gymToken)];
    const orchestrator = await first.connect(orchestratorToken);
    await Promise.all(
      gyms.map(async (connection) => {
        expect(unwrap(await connection.whoami()).seat).toBe("gym");
        // A role has the host's rights, so a verb reserved for them answers.
        expect(unwrap(await connection.list()).seats).toHaveLength(0);
        connection.close();
      }),
    );
    expect(unwrap(await orchestrator.whoami()).seat).toBe("orchestrator");
    orchestrator.close();
    expect(await first.stop()).toBe(0);

    const second = await bootDaemon(home, { roles: ["gym", "orchestrator"] });
    cleanups.add(async () => {
      await second.stop().catch(() => undefined);
    });
    const rotated = await second.root.readRoleToken("gym");
    expect(rotated).not.toBe(gymToken);
    const refusals = await Promise.all(
      [gymToken, orchestratorToken].map((stale) =>
        createSeatdClient({ socketPath: second.root.config.socketPath, token: stale }),
      ),
    );
    for (const refused of refusals) {
      expect(refusalOf(refused).error).toBe("PRINCIPAL_DENIED");
    }
    const gym = await second.connect(rotated);
    expect(unwrap(await gym.whoami()).seat).toBe("gym");
    gym.close();
  });

  test("with no roles configured, only the host's token file is written", async () => {
    const daemon = await cleanups.startDaemon();
    expect(await Bun.file(`${daemon.home.rootDir}/gym.token`).exists()).toBe(false);
    expect(await Bun.file(`${daemon.home.rootDir}/orchestrator.token`).exists()).toBe(false);
    expect(await modeOf(`${daemon.home.rootDir}/host.token`)).toBe(OWNER_ONLY_MODE);
  });
});

describe("identify", () => {
  test("the host, a role and a seat learn which live seat a token names, and every other token is refused alike", async () => {
    const daemon = await cleanups.startDaemon({ roles: ["gym"] });
    expect(daemon.host.hasCapability("token-identify")).toBe(true);
    const gymToken = await daemon.root.readRoleToken("gym");
    const gym = await daemon.connect(gymToken);
    const spawned = unwrap(await daemon.host.spawn({ seat: "grader-7", provider: "claude" }));

    expect(unwrap(await daemon.host.identify(spawned.token))).toEqual({ seat: "grader-7" });
    expect(unwrap(await gym.identify(spawned.token))).toEqual({ seat: "grader-7" });

    const minted = unwrap(await daemon.host.mintAttachToken("grader-7"));
    for (const token of [daemon.hostToken, gymToken, minted.token, "", "0".repeat(TOKEN_HEX_LENGTH)]) {
      expect(refusalOf(await gym.identify(token))).toEqual({
        error: "PRINCIPAL_DENIED",
        reason: "token does not name a live seat",
      });
    }
    // Asking about the attach token did not spend it: it still opens its one connection.
    const attached = await daemon.connect(minted.token);
    expect(attached.isOpen).toBe(true);
    attached.close();

    const seat = await daemon.connect(spawned.token);
    expect(unwrap(await seat.identify(spawned.token))).toEqual({ seat: "grader-7" });
    seat.close();

    expect(unwrap(await drive(daemon.root, daemon.host.kill("grader-7"))).isKilled).toBe(true);
    expect(refusalOf(await gym.identify(spawned.token))).toEqual({
      error: "PRINCIPAL_DENIED",
      reason: "token does not name a live seat",
    });
    gym.close();
  });

  test("a missing or non-string token is malformed, over a raw connection", async () => {
    const daemon = await cleanups.startDaemon({ roles: ["gym"] });
    const raw = await connectRaw(daemon.root.config.socketPath, await daemon.root.readRoleToken("gym"));
    const frames: readonly JsonObject[] = [
      { verb: "identify" },
      { verb: "identify", args: {} },
      { verb: "identify", args: { token: 7 } },
      { verb: "identify", args: { token: null } },
    ];
    for (const frame of frames) {
      raw.send(frame);
      expect(await raw.next()).toEqual({
        ok: false,
        error: "MALFORMED",
        reason: "identify requires a token string",
      });
    }
    raw.close();
  });
});

describe("whoami's kind (19-contracts.md section 4.1)", () => {
  test("the client asks for it once the hello offers it, so a seat named host is told from the host and from a role", async () => {
    const daemon = await cleanups.startDaemon({ roles: ["gym"] });
    expect(daemon.host.hasCapability("whoami-kind")).toBe(true);
    const spawned = unwrap(await daemon.host.spawn({ seat: "host", provider: "claude" }));
    const seat = await daemon.connect(spawned.token);
    const gym = await daemon.connect(await daemon.root.readRoleToken("gym"));
    expect(unwrap(await seat.whoami())).toEqual({ seat: "host", kind: "seat" });
    expect(unwrap(await daemon.host.whoami())).toEqual({ seat: "host", kind: "host" });
    expect(unwrap(await gym.whoami())).toEqual({ seat: "gym", kind: "role" });
    seat.close();
    gym.close();
    expect(unwrap(await drive(daemon.root, daemon.host.kill("host"))).isKilled).toBe(true);
  });

  test("a call that does not ask gets protocol 1's reply, and a kind that is not a boolean is malformed", async () => {
    const daemon = await cleanups.startDaemon();
    const raw = await connectRaw(daemon.root.config.socketPath, daemon.hostToken);
    raw.send({ verb: "whoami" });
    expect(await raw.next()).toEqual({ ok: true, result: { seat: "host" } });
    raw.send({ verb: "whoami", args: { kind: true } });
    expect(await raw.next()).toEqual({ ok: true, result: { seat: "host", kind: "host" } });
    raw.send({ verb: "whoami", args: { kind: "yes" } });
    expect(await raw.next()).toEqual({
      ok: false,
      error: "MALFORMED",
      reason: "whoami kind must be a boolean",
    });
    raw.close();
  });
});

describe("subscribe with exitDetail", () => {
  test("a role hears how a labeled episode ended, and a later detailed subscribe still receives the exit", async () => {
    const daemon = await cleanups.startDaemon({ roles: ["gym"] });
    expect(daemon.host.hasCapability("exit-detail")).toBe(true);
    const gymToken = await daemon.root.readRoleToken("gym");
    const gym = await daemon.connect(gymToken);
    const spawned = unwrap(
      await daemon.host.spawn({
        seat: "grader-7",
        provider: "claude",
        episodeLabel: "ep-41",
        labels: { run: "nightly-12" },
      }),
    );
    const labels = { run: "nightly-12", episodeLabel: "ep-41" };
    unwrap(await gym.subscribe("grader-7", { isExitDetailed: true }));
    expect(unwrap(await drive(daemon.root, daemon.host.kill("grader-7"))).isKilled).toBe(true);

    let heard: unknown;
    for await (const event of gym.events()) {
      if (event.kind === "exit") {
        heard = event;
        break;
      }
    }
    const detail = { kind: "exit" as const, seat: "grader-7", end: "killed", pid: spawned.pid, labels };
    expect(heard).toEqual(detail);

    // A plain subscribe finds no screen, and a detailed one receives the retained exit after its ack.
    const late = await daemon.connect(gymToken);
    expect(refusalOf(await late.subscribe("grader-7")).error).toBe("UNKNOWN_SEAT");
    expect(unwrap(await late.subscribe("grader-7", { isExitDetailed: true })).seat).toBe("grader-7");
    expect((await late.events().next()).value).toEqual(detail);
    late.close();
    gym.close();
  });
});
