import { expect, test } from "bun:test";
import { createProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import { PIPE_FIRST_TARGET_WAIT_MS } from "#features/seats/seat-pipe-input-targets.service.ts";
import { okResult, onlyResponse, settled, untilUnread } from "./_connection-peer.ts";
import { hostPeer, startedWorld } from "./_connection-world.ts";

const PIPE_PID = 7100;
const SHORT_GAP_MS = 1;

test("an unaddressed answer cannot land on another question after a launcher reconnects", async () => {
  const world = await startedWorld({ isCapping: true, lives: createProcessSignalsMemory() });
  try {
    const launcher = await hostPeer(world);
    const caller = await hostPeer(world);
    const seat = "desk-1";
    launcher.verb("pipeSpawn", { seat, provider: "/bin/bash", workDir: "/home/m/x", extraArgs: [] });
    await untilUnread(launcher, 1);
    const { token } = okResult(onlyResponse(launcher.messages()));
    if (typeof token !== "string") {
      throw new Error("the pipe launch returned no token");
    }
    world.features.pids.run(PIPE_PID);
    launcher.verb("pipeReport", { seat, token, event: "started", pid: PIPE_PID });
    await untilUnread(launcher, 1);
    okResult(onlyResponse(launcher.messages()));

    caller.verb("pipeControl", { seat, action: { kind: "answerQuestion", deny: true } });
    await settled();
    world.clock.advance(PIPE_FIRST_TARGET_WAIT_MS + 1);
    launcher.verb("pipeInput", { seat, token, capabilities: ["answer-question"] });
    await untilUnread(caller, 1);
    expect(okResult(onlyResponse(caller.messages()))).toMatchObject({
      status: "not-pending",
      reason: expect.stringContaining("--tool-use"),
    });
    await settled();
    world.clock.advance(PIPE_HOLD_MS);
    await untilUnread(launcher, 1);
    expect(okResult(onlyResponse(launcher.messages()))).toEqual({});

    // This poll disconnects within the ready window. A subsequent question must not inherit
    // a denial sent in the gap, even if the same launcher polls again one millisecond later.
    launcher.verb("pipeInput", { seat, token, capabilities: ["answer-question"] });
    await settled();
    launcher.connection.hooks.closed();
    await settled();
    const returning = await hostPeer(world);
    caller.verb("pipeControl", { seat, action: { kind: "answerQuestion", deny: true } });
    await settled();
    world.clock.advance(SHORT_GAP_MS);
    returning.verb("pipeInput", { seat, token, capabilities: ["answer-question"] });
    await untilUnread(caller, 1);
    expect(okResult(onlyResponse(caller.messages()))).toMatchObject({
      status: "not-pending",
      reason: expect.stringContaining("--tool-use"),
    });
    await settled();
    world.clock.advance(PIPE_HOLD_MS);
    await untilUnread(returning, 1);
    expect(okResult(onlyResponse(returning.messages()))).toEqual({});
  } finally {
    await world.server.close();
  }
});
