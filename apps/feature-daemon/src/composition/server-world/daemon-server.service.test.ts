import { describe, expect, test } from "bun:test";
import { AUTH_DEADLINE_MS } from "@seatd/protocol/limits";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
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
  test("a second listen is refused while the server holds the socket", async () => {
    const world = await startedWorld();
    const socketPath = parseSocketPath(SOCKET_PATH);
    if (!socketPath.ok) {
      throw new Error("bad socket path in test");
    }
    const second = await world.server.listen(socketPath.value);
    expect(second.ok).toBe(false);
    if (second.ok) {
      throw new Error("expected the second listen to fail");
    }
    expect(second.error.reason).toBe("already listening");
    await world.server.close();
  });

  test("a listener refusal becomes the server's own listen failure", async () => {
    const features = createMemoryFeatures();
    const clock = createManualClock();
    const listener = createMemoryListener();
    listener.refuseNextListen("lease held");
    const server = createServer({ listener, features: features.ports, clock, logger: createMemoryLogger() });
    const socketPath = parseSocketPath("/tmp/seatd-lease-test.sock");
    if (!socketPath.ok) {
      throw new Error("bad socket path in test");
    }
    const bound = await server.listen(socketPath.value);
    expect(bound.ok).toBe(false);
    if (bound.ok) {
      throw new Error("expected the refused listen to fail");
    }
    expect(bound.error.reason).toBe("lease held");
  });

  test("the socket path parses absolute and refuses relative", () => {
    const absolute = parseSocketPath("/tmp/seatd.sock");
    expect(absolute.ok).toBe(true);
    expect(parseSocketPath("relative.sock").ok).toBe(false);
  });
});

describe("the handshake", () => {
  test("the host token the daemon published is answered with an authenticated hello", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    const result = okResult(onlyResponse(peer.messages()));
    expect(result.authenticated).toBe(true);
    expect(result.protocolVersion).toBe(1);
    expect(arrayOf(result.capabilities ?? []).length).toBeGreaterThan(0);
    await world.server.close();
  });

  test("an unknown token is refused and the socket ended", async () => {
    const world = await startedWorld();
    const peer = await connected(world, "no-such-token");
    const response = onlyResponse(peer.messages());
    expect(errorOf(response).error).toBe("PRINCIPAL_DENIED");
    expect(peer.connection.transport.isEnded).toBe(true);
    await world.server.close();
  });

  test("bytes that are not a frame are refused before auth", async () => {
    const world = await startedWorld();
    const peer = new Peer(world.listener.openConnection());
    peer.sendBytes(new TextEncoder().encode("hello"));
    await untilUnread(peer, 1);
    const response = onlyResponse(peer.messages());
    expect(errorOf(response).error).toBe("PRINCIPAL_DENIED");
    expect(peer.connection.transport.isEnded).toBe(true);
    await world.server.close();
  });

  test("the same host token on a second socket succeeds and both keep working", async () => {
    const world = await startedWorld();
    const first = await hostPeer(world);
    first.messages();
    const second = await hostPeer(world);
    expect(onlyResponse(second.messages()).ok).toBe(true);
    first.verb("whoami");
    await untilUnread(first, 1);
    expect(okResult(onlyResponse(first.messages())).seat).toBe("host");
    second.verb("whoami");
    await untilUnread(second, 1);
    expect(okResult(onlyResponse(second.messages())).seat).toBe("host");
    await world.server.close();
  });

  test("a peer that never sends its token is destroyed at the auth deadline", async () => {
    const world = await startedWorld();
    const peer = new Peer(world.listener.openConnection());
    world.clock.advance(AUTH_DEADLINE_MS);
    await settled();
    expect(peer.connection.transport.isDestroyed).toBe(true);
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

describe("closing the server", () => {
  test("close destroys the open connections and stops accepting", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    peer.messages();
    await world.server.close();
    expect(peer.connection.transport.isDestroyed).toBe(true);
    expect(world.listener.isStopped).toBe(true);
    expect(() => world.listener.openConnection()).toThrow();
    await world.server.close();
  });

  test("close destroys a peer that has not sent its token, which cannot authenticate after", async () => {
    const world = await startedWorld();
    const early = new Peer(world.listener.openConnection());
    await world.server.close();
    expect(early.connection.transport.isDestroyed).toBe(true);
    // A token that arrives behind the close opens nothing: no hello, no verb answered.
    early.token(world.features.hostToken());
    early.verb("whoami");
    await settled();
    expect(early.unreadCount()).toBe(0);
  });
});
