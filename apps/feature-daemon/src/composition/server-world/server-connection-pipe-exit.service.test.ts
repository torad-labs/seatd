import { expect, test } from "bun:test";
import { readPipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import { PIPE_LIVENESS_POLL_MS } from "#features/seats/seat-pipes.service.ts";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { okResult, onlyResponse, type Peer, settled, untilUnread } from "./_connection-peer.ts";
import { endedEpisodes, hostPeer, IDLE_LEASE_MS, seatNamed, startedWorld } from "./_connection-world.ts";

/*
 * A pipe seat whose launcher's connection the server closes as idle, before its program ends or while the daemon
 * waits for the program's exit: the launcher is still there, and reports the exit on a connection of its own.
 */

const seat = seatNamed("desk-1");
const LAUNCHED_PID = 7100;
/** Looks on each side of the idle close, so that it falls before the program's end or into the wait for its report. */
const LOOKS = 3;

type World = Awaited<ReturnType<typeof startedWorld>>;

async function replyTo(peer: Peer): Promise<ReturnType<typeof okResult>> {
  await untilUnread(peer, 1);
  return okResult(onlyResponse(peer.messages()));
}

/** A launch on a connection of its launcher's, whose program the launcher has said it started. */
async function launched(world: World): Promise<{ launcher: Peer; token: string; scope: ScopeName }> {
  const launcher = await hostPeer(world);
  launcher.verb("pipeSpawn", {
    seat,
    provider: "/bin/bash",
    workDir: "/home/op/project",
    extraArgs: [],
  });
  const plan = readPipeSpawnResult(await replyTo(launcher));
  if (!plan.ok) {
    throw new Error("the plan could not be read");
  }
  const { token } = plan.value;
  const scope = parseScopeName(plan.value.scope ?? "");
  if (!scope.ok) {
    throw new Error("the plan named no scope");
  }
  launcher.verb("pipeReport", { seat, token, event: "started", pid: LAUNCHED_PID });
  await replyTo(launcher);
  return { launcher, token, scope: scope.value };
}

async function looks(world: World): Promise<void> {
  for (let look = 0; look < LOOKS; look += 1) {
    world.clock.advance(PIPE_LIVENESS_POLL_MS);
    await settled();
  }
}

test("an exit its launcher reports after the server closed its idle connection is the seat's exit", async () => {
  for (const hasEndedFirst of [false, true]) {
    const world = await startedWorld({ isCapping: true });
    const { launcher, token, scope } = await launched(world);
    world.clock.advance(IDLE_LEASE_MS - LOOKS * PIPE_LIVENESS_POLL_MS);
    if (hasEndedFirst) {
      world.features.scopes.loseLeader(scope);
    }
    await looks(world);
    expect(launcher.connection.transport.isDestroyed).toBe(true);
    launcher.connection.hooks.closed();
    world.features.scopes.loseLeader(scope);
    await looks(world);

    const again = await hostPeer(world);
    again.verb("pipeReport", { seat, token, event: "exited", code: 0 });
    await replyTo(again);
    await settled();
    const exits = endedEpisodes(world, seat).map(
      (episode) => world.features.episodes.get(episode)?.terminal?.exit,
    );
    expect(exits, `program ended before the close: ${hasEndedFirst}`).toEqual([
      { code: 0, signal: undefined },
    ]);
    await world.server.close();
  }
});
