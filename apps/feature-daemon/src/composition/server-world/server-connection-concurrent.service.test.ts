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
// The protocol version a hello announces.
const PROTOCOL_VERSION = 1;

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
  test("a second host connection on the same token succeeds and both can call verbs", async () => {
    const world = await startedWorld();
    const first = await hostPeer(world);
    const second = await hostPeer(world);
    expect(await probeConnection(first)).toEqual(ANSWERS_AS_HOST);
    expect(await probeConnection(second)).toEqual(ANSWERS_AS_HOST);
    const [helloFirst] = first.allMessages();
    const [helloSecond] = second.allMessages();
    if (helloFirst?.kind !== "response" || helloSecond?.kind !== "response") {
      throw new Error("expected hello responses");
    }
    expect(okResult(helloFirst.response).protocolVersion).toBe(PROTOCOL_VERSION);
    expect(okResult(helloSecond.response).protocolVersion).toBe(PROTOCOL_VERSION);
    await world.server.close();
  });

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

  test("three host connections on one token all authenticate and each answers its own verbs", async () => {
    const world = await startedWorld();
    const peers = await hostPeers(world, CONNECTIONS_ON_ONE_TOKEN);
    expect(await probeAll(peers)).toEqual(allAnswerAsHost(CONNECTIONS_ON_ONE_TOKEN));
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
    second.connection.hooks.closed();
    const { peer: fourth, reply } = await peerOnToken(world, world.features.hostToken());
    expect(reply.ok).toBe(true);
    expect(await probeAll([first, third, fourth])).toEqual(allAnswerAsHost(CONNECTIONS_ON_ONE_TOKEN));
    await world.server.close();
  });

  test("a seat token's binding is freed when its connection closes, and the token still lets a new one in", async () => {
    const world = await startedWorld();
    const { token } = await liveSeat(world, "agent-1");
    const first = await peerOnToken(world, token);
    expect(first.reply.ok).toBe(true);
    first.peer.connection.hooks.closed();
    const second = await peerOnToken(world, token);
    expect(second.reply.ok).toBe(true);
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

  test("a seat's token holds a second connection while the first lives, and both answer as the seat", async () => {
    const world = await startedWorld();
    const { seat, token } = await liveSeat(world, "agent-1");
    const first = await peerOnToken(world, token);
    const second = await peerOnToken(world, token);
    expect([first.reply.ok, second.reply.ok]).toEqual([true, true]);
    for (const { peer } of [first, second]) {
      peer.verb("whoami");
    }
    await Promise.all([untilUnread(first.peer, 1), untilUnread(second.peer, 1)]);
    expect(okResult(onlyResponse(first.peer.messages())).seat).toBe(seat);
    expect(okResult(onlyResponse(second.peer.messages())).seat).toBe(seat);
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

  test("revoking a seat closes every connection bound to its principals but leaves host connections alive", async () => {
    const world = await startedWorld();
    const { seat, token } = await liveSeat(world, "agent-1");
    const doomed = await tokenPeer(world, token);
    const hostA = await hostPeer(world);
    const hostB = await hostPeer(world);
    hostA.verb("kill", { seat });
    await untilUnread(hostA, 1);
    expect(okResult(onlyResponse(hostA.messages())).killed).toBe(true);
    expect(doomed.connection.transport.isDestroyed).toBe(true);
    expect(hostA.connection.transport.isDestroyed).toBe(false);
    expect(await probeConnection(hostB)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });
});
