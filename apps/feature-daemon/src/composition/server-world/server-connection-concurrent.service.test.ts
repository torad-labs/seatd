import { describe, expect, test } from "bun:test";
import { type Principal, parseRoleName } from "#kernel/principal.ts";
import {
  ANSWERS_AS_HOST,
  type ConnectionProbe,
  okResult,
  onlyEvent,
  onlyResponse,
  outputChunk,
  type Peer,
  probeConnection,
  untilUnread,
} from "./_connection-peer.ts";
import {
  attachedPeer,
  attachTokenFor,
  hostPeer,
  liveSeat,
  peerOnToken,
  printed,
  refusalOf,
  startedWorld,
  tokenPeer,
  type World,
} from "./_connection-world.ts";

// Connections a test opens on one token, where it needs more than two.
const CONNECTIONS_ON_ONE_TOKEN = 3;

/** A configured role's principal, by the name `SEATD_ROLES` would give it. */
function roleOf(raw: string): Principal {
  const parsed = parseRoleName(raw);
  if (!parsed.ok) {
    throw new Error(`test role name ${raw} is not valid`);
  }
  return { kind: "role", role: parsed.value };
}

/** `count` host connections, opened together. */
function hostPeers(world: World, count: number): Promise<Peer[]> {
  return Promise.all(Array.from({ length: count }, () => hostPeer(world)));
}

/** What probing each peer's connection should find when every one is alive and answers as the host. */
function allAnswerAsHost(count: number): ConnectionProbe[] {
  return Array.from({ length: count }, () => ANSWERS_AS_HOST);
}

function probeAll(peers: readonly Peer[]): Promise<ConnectionProbe[]> {
  return Promise.all(peers.map((peer) => probeConnection(peer)));
}

describe("concurrent connections", () => {
  test("two host connections on one token both stream output from the same seat", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const first = await attachedPeer(world, seat);
    const second = await attachedPeer(world, seat);
    await printed(process, "shared");
    expect(outputChunk(onlyEvent(first.messages(), 0))).toBe("shared");
    expect(outputChunk(onlyEvent(second.messages(), 0))).toBe("shared");
    await world.server.close();
  });
});

describe("concurrent connections that close", () => {
  test("a closing host connection frees only its own binding", async () => {
    const world = await startedWorld();
    const [first, second, third] = await hostPeers(world, CONNECTIONS_ON_ONE_TOKEN);
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("three peers expected");
    }
    expect(await probeAll([first, second, third])).toEqual(allAnswerAsHost(CONNECTIONS_ON_ONE_TOKEN));
    second.connection.hooks.closed();
    const { peer: fourth, reply } = await peerOnToken(world, world.features.hostToken());
    expect(reply.ok).toBe(true);
    expect(await probeAll([first, third, fourth])).toEqual(allAnswerAsHost(CONNECTIONS_ON_ONE_TOKEN));
    await world.server.close();
  });
});

describe("concurrent connections on a revoked principal's token", () => {
  test("revoking a privileged principal destroys every connection bound to its token and no other", async () => {
    const world = await startedWorld({ roles: ["gym"] });
    const gymToken = world.features.roleToken("gym");
    const gyms = await Promise.all(
      Array.from({ length: CONNECTIONS_ON_ONE_TOKEN }, () => tokenPeer(world, gymToken)),
    );
    const host = await hostPeer(world);
    const [closed] = gyms;
    if (closed === undefined) {
      throw new Error("three gym peers expected");
    }
    closed.connection.hooks.closed();
    // What the composition root delivers when it reissues the gym's token.
    world.features.deliverRevoked([roleOf("gym")]);
    for (const peer of gyms) {
      expect(peer.connection.transport.isDestroyed).toBe(peer !== closed);
    }
    expect(await probeConnection(host)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });

  test("an attach token is spent by its first connection, so a second one on it is refused", async () => {
    const world = await startedWorld();
    const { seat } = await liveSeat(world, "agent-1");
    const token = attachTokenFor(world, seat);
    const first = await peerOnToken(world, token);
    expect(first.reply.ok).toBe(true);
    expect(await refusalOf(world, token)).toBe("PRINCIPAL_DENIED");
    await world.server.close();
  });
});

describe("concurrent connections on role tokens, and a killed seat's", () => {
  test("configured role tokens also allow concurrent connections, and each answers whoami with its bare name", async () => {
    const world = await startedWorld({ roles: ["gym", "orchestrator"] });
    const gymToken = world.features.roleToken("gym");
    const orchestratorToken = world.features.roleToken("orchestrator");
    const tokens = [gymToken, gymToken, orchestratorToken, orchestratorToken];
    const opened = await Promise.all(tokens.map((token) => peerOnToken(world, token)));
    expect(opened.map(({ reply }) => reply.ok)).toEqual([true, true, true, true]);
    const probes = await probeAll(opened.map(({ peer }) => peer));
    expect(probes.map((probe) => probe.answeredSeat)).toEqual(["gym", "gym", "orchestrator", "orchestrator"]);
    await world.server.close();
  });

  test("a seat token admits concurrent and replacement clients until revocation closes just its live bindings", async () => {
    const world = await startedWorld();
    const { seat, token } = await liveSeat(world, "agent-1");
    const first = await peerOnToken(world, token);
    expect(first.reply.ok).toBe(true);
    first.peer.connection.hooks.closed();

    const second = await peerOnToken(world, token);
    const replacement = await peerOnToken(world, token);
    expect([second.reply.ok, replacement.reply.ok]).toEqual([true, true]);
    second.peer.verb("whoami");
    replacement.peer.verb("whoami");
    await Promise.all([untilUnread(second.peer, 1), untilUnread(replacement.peer, 1)]);
    expect(okResult(onlyResponse(second.peer.messages())).seat).toBe(seat);
    expect(okResult(onlyResponse(replacement.peer.messages())).seat).toBe(seat);

    const hostA = await hostPeer(world);
    const hostB = await hostPeer(world);
    hostA.verb("kill", { seat });
    await untilUnread(hostA, 1);
    expect(okResult(onlyResponse(hostA.messages())).killed).toBe(true);
    expect(second.peer.connection.transport.isDestroyed).toBe(true);
    expect(replacement.peer.connection.transport.isDestroyed).toBe(true);
    expect(first.peer.connection.transport.isDestroyed).toBe(false);
    expect(await refusalOf(world, token)).toBe("PRINCIPAL_DENIED");
    expect(hostA.connection.transport.isDestroyed).toBe(false);
    expect(await probeConnection(hostB)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });
});
