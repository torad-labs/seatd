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

// Connections a test opens together on one token.
const CONNECTIONS_ON_ONE_TOKEN = 3;

/** A configured role's principal, by the name `SEATD_ROLES` would give it. */
function roleOf(raw: string): Principal {
  const parsed = parseRoleName(raw);
  if (!parsed.ok) {
    throw new Error(`test role name ${raw} is not valid`);
  }
  return { kind: "role", role: parsed.value };
}

/** Connections on `token`, opened together. */
function peersOn(world: World, token: string): Promise<Peer[]> {
  return Promise.all(Array.from({ length: CONNECTIONS_ON_ONE_TOKEN }, () => tokenPeer(world, token)));
}

function probeAll(peers: readonly Peer[]): Promise<ConnectionProbe[]> {
  return Promise.all(peers.map((peer) => probeConnection(peer)));
}

/** What probing the connections on one token finds while every one is alive and answers by `name`. */
function allAnswerAs(name: string): ConnectionProbe[] {
  return Array.from({ length: CONNECTIONS_ON_ONE_TOKEN }, () => ({ isDestroyed: false, answeredSeat: name }));
}

describe("concurrent connections on one token", () => {
  test("closing one frees only its own binding, and revoking a role destroys the open ones on its token and no others", async () => {
    const world = await startedWorld({ roles: ["gym", "orchestrator"] });
    const gyms = await peersOn(world, world.features.roleToken("gym"));
    const hosts = await peersOn(world, world.features.hostToken());
    const orchestrators = await peersOn(world, world.features.roleToken("orchestrator"));
    expect(await probeAll(gyms)).toEqual(allAnswerAs("gym"));
    expect(await probeAll(hosts)).toEqual(allAnswerAs("host"));
    expect(await probeAll(orchestrators)).toEqual(allAnswerAs("orchestrator"));

    const [closedGym] = gyms;
    const [firstHost, closedHost, thirdHost] = hosts;
    if (
      closedGym === undefined ||
      firstHost === undefined ||
      closedHost === undefined ||
      thirdHost === undefined
    ) {
      throw new Error("three peers expected on each token");
    }
    closedHost.connection.hooks.closed();
    const { peer: fourthHost, reply } = await peerOnToken(world, world.features.hostToken());
    expect(reply.ok).toBe(true);
    const openHosts = [firstHost, thirdHost, fourthHost];
    expect(await probeAll(openHosts)).toEqual(allAnswerAs("host"));

    closedGym.connection.hooks.closed();
    // What the composition root delivers when it reissues the gym's token.
    world.features.deliverRevoked([roleOf("gym")]);
    expect(gyms.map((peer) => peer.connection.transport.isDestroyed)).toEqual([false, true, true]);
    expect(await probeAll(openHosts)).toEqual(allAnswerAs("host"));
    expect(await probeAll(orchestrators)).toEqual(allAnswerAs("orchestrator"));
    await world.server.close();
  });
});

describe("concurrent connections to one seat", () => {
  test("two raw attaches both stream its output, an attach token admits one connection, and the seat's own token any until a kill revokes it for all", async () => {
    const world = await startedWorld();
    const { seat, process, token } = await liveSeat(world, "agent-1");
    const attached = [await attachedPeer(world, seat), await attachedPeer(world, seat)];
    await printed(process, "shared");
    expect(attached.map((peer) => outputChunk(onlyEvent(peer.messages(), 0)))).toEqual(["shared", "shared"]);
    const attachToken = attachTokenFor(world, seat);
    expect((await peerOnToken(world, attachToken)).reply.ok).toBe(true);
    expect(await refusalOf(world, attachToken)).toBe("PRINCIPAL_DENIED");

    const first = await peerOnToken(world, token);
    const second = await peerOnToken(world, token);
    expect([first.reply.ok, second.reply.ok]).toEqual([true, true]);
    for (const { peer } of [first, second]) {
      peer.verb("whoami");
    }
    await Promise.all([untilUnread(first.peer, 1), untilUnread(second.peer, 1)]);
    expect(okResult(onlyResponse(first.peer.messages())).seat).toBe(seat);
    expect(okResult(onlyResponse(second.peer.messages())).seat).toBe(seat);
    first.peer.connection.hooks.closed();
    const replacement = await peerOnToken(world, token);
    expect(replacement.reply.ok).toBe(true);
    expect((await probeConnection(replacement.peer)).answeredSeat).toBe(seat);
    const hostA = await hostPeer(world);
    const hostB = await hostPeer(world);
    hostA.verb("kill", { seat });
    await untilUnread(hostA, 1);
    expect(okResult(onlyResponse(hostA.messages())).killed).toBe(true);
    expect(second.peer.connection.transport.isDestroyed).toBe(true);
    expect(replacement.peer.connection.transport.isDestroyed).toBe(true);
    // The closed one had no binding left to destroy.
    expect(first.peer.connection.transport.isDestroyed).toBe(false);
    expect(await refusalOf(world, token)).toBe("PRINCIPAL_DENIED");
    expect(hostA.connection.transport.isDestroyed).toBe(false);
    expect(await probeConnection(hostB)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });
});
