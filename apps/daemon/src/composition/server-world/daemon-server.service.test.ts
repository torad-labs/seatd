import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { AUTH_DEADLINE_MS } from "@seatd/protocol/limits";
import { createServer, parseSocketPath } from "#server/daemon-server.service.ts";
import { createMemoryListener } from "#server/socket-listener.memory.ts";
import {
  arrayOf,
  connected,
  errorOf,
  hostPeer,
  okResult,
  onlyResponse,
  Peer,
  SOCKET_PATH,
  settled,
  startedWorld,
  untilUnread,
} from "./_daemon-server-world.ts";
import { createMemoryFeatures } from "./feature-ports.memory.ts";

describe("binding the socket", () => {
  test("a refused bind can be retried but the server cannot take the same socket twice", async () => {
    const features = createMemoryFeatures();
    const clock = createManualClock();
    const listener = createMemoryListener();
    listener.refuseNextListen("lease held");
    const server = createServer({ listener, features: features.ports, clock, logger: createMemoryLogger() });
    expect(parseSocketPath("relative.sock").ok).toBe(false);
    const socketPath = parseSocketPath(SOCKET_PATH);
    if (!socketPath.ok) {
      throw new Error("bad socket path in test");
    }
    const bound = await server.listen(socketPath.value);
    expect(bound.ok).toBe(false);
    if (bound.ok) {
      throw new Error("expected the refused listen to fail");
    }
    expect(bound.error.reason).toBe("lease held");

    // Refusal leaves the server unbound; only a successful listen holds the path.
    expect((await server.listen(socketPath.value)).ok).toBe(true);
    expect(await server.listen(socketPath.value)).toEqual({
      ok: false,
      error: { reason: "already listening" },
    });
    await server.close();
  });
});

describe("the handshake", () => {
  test("an invalid token and malformed bytes end only their own connections with the same denial", async () => {
    const world = await startedWorld();
    const malformed = new Peer(world.listener.openConnection());
    malformed.sendBytes(new TextEncoder().encode("hello"));
    const unknown = await connected(world, "no-such-token");
    await untilUnread(malformed, 1);

    const denial = onlyResponse(unknown.messages());
    expect(denial).toEqual({ ok: false, error: "PRINCIPAL_DENIED", reason: "invalid or missing token" });
    expect(errorOf(onlyResponse(malformed.messages())).error).toBe(errorOf(denial).error);
    expect(unknown.connection.transport.isEnded).toBe(true);
    expect(malformed.connection.transport.isEnded).toBe(true);
    await world.server.close();
  });

  test("the auth deadline spares both host clients, but shutdown closes authenticated and pending sockets", async () => {
    const world = await startedWorld();
    const first = await hostPeer(world);
    const hello = okResult(onlyResponse(first.messages()));
    expect(hello.authenticated).toBe(true);
    expect(hello.protocolVersion).toBe(1);
    expect(arrayOf(hello.capabilities ?? []).length).toBeGreaterThan(0);
    const second = await hostPeer(world);
    expect(okResult(onlyResponse(second.messages()))).toEqual(hello);
    const peer = new Peer(world.listener.openConnection());
    world.clock.advance(AUTH_DEADLINE_MS);
    await settled();
    expect(peer.connection.transport.isDestroyed).toBe(true);
    expect(first.connection.transport.isDestroyed).toBe(false);
    expect(second.connection.transport.isDestroyed).toBe(false);
    first.verb("whoami");
    await untilUnread(first, 1);
    expect(okResult(onlyResponse(first.messages())).seat).toBe("host");
    second.verb("whoami");
    await untilUnread(second, 1);
    expect(okResult(onlyResponse(second.messages())).seat).toBe("host");

    const early = new Peer(world.listener.openConnection());
    await world.server.close();
    expect(first.connection.transport.isDestroyed).toBe(true);
    expect(second.connection.transport.isDestroyed).toBe(true);
    expect(world.listener.isStopped).toBe(true);
    expect(() => world.listener.openConnection()).toThrow();
    expect(early.connection.transport.isDestroyed).toBe(true);
    // A token that arrives behind the close opens nothing: no hello, no verb answered.
    early.token(world.features.hostToken());
    early.verb("whoami");
    await settled();
    expect(early.unreadCount()).toBe(0);
    await world.server.close();
  });
});

describe("the daemon's builds", () => {
  test("the hello keeps its four fields and lists builds, and the builds verb names the daemon's and its holder's", async () => {
    const daemon = {
      kind: "built",
      version: "0.2.0",
      commit: "a054e54",
      dirty: false,
      bun: "1.4.5",
      id: "d",
    } as const;
    const world = await startedWorld({ builds: { daemon, holder: null } });
    const peer = await hostPeer(world);
    const hello = okResult(onlyResponse(peer.messages()));
    expect(Object.keys(hello)).toEqual(["authenticated", "protocolVersion", "capabilities", "writeEnc"]);
    expect(arrayOf(hello.capabilities ?? [])).toContain("builds");

    peer.verb("builds");
    await untilUnread(peer, 1);
    // A holder that named no build is an older one: said as null, not left out.
    expect(okResult(onlyResponse(peer.messages()))).toEqual({ daemon, holder: null });
    await world.server.close();
  });

  test("a daemon with no holder names no holder's build", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    peer.messages();

    peer.verb("builds");
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages()))).toEqual({ daemon: { kind: "source", bun: "1.4.5" } });
    await world.server.close();
  });
});
