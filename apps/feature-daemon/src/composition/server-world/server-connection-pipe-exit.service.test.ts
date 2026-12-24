import { expect, test } from "bun:test";
import { readPipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import { PIPE_LIVENESS_POLL_MS } from "#features/seats/seat-pipes.service.ts";
import { parseScopeName } from "#kernel/scope-name.ts";
import { okResult, onlyResponse, type Peer, settled, untilUnread } from "./_connection-peer.ts";
import { endedEpisodes, hostPeer, IDLE_LEASE_MS, seatNamed, startedWorld } from "./_connection-world.ts";

/*
 * A pipe seat whose launcher's connection the server closes as idle while the program runs: the launcher is still
 * there and connects again a second later, so a program that ends in between is still its launcher's to report.
 */

const seat = seatNamed("desk-1");
const LAUNCHED_PID = 7100;

async function replyTo(peer: Peer): Promise<ReturnType<typeof okResult>> {
  await untilUnread(peer, 1);
  return okResult(onlyResponse(peer.messages()));
}

test("an exit reported after the server closed the launcher's idle connection is the seat's exit", async () => {
  const world = await startedWorld({ isCapping: true });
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
  const { token, scope } = plan.value;
  launcher.verb("pipeReport", { seat, token, event: "started", pid: LAUNCHED_PID });
  await replyTo(launcher);

  world.clock.advance(IDLE_LEASE_MS);
  await settled();
  expect(launcher.connection.transport.isDestroyed).toBe(true);
  launcher.connection.hooks.closed();
  const parsed = parseScopeName(scope ?? "");
  if (!parsed.ok) {
    throw new Error("the plan named no scope");
  }
  world.features.scopes.loseLeader(parsed.value);
  world.clock.advance(PIPE_LIVENESS_POLL_MS);
  await settled();

  const again = await hostPeer(world);
  again.verb("pipeReport", { seat, token, event: "exited", code: 0 });
  await replyTo(again);
  await settled();
  const exits = endedEpisodes(world, seat).map(
    (episode) => world.features.episodes.get(episode)?.terminal?.exit,
  );
  expect(exits).toEqual([{ code: 0, signal: undefined }]);
  await world.server.close();
});
