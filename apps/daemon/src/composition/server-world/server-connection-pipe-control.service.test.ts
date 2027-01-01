import { expect, test } from "bun:test";
import { createProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import { PIPE_FIRST_TARGET_WAIT_MS } from "#features/seats/seat-pipe-input-targets.service.ts";
import { errorOf, objectOf, okResult, onlyResponse, settled, untilUnread } from "./_connection-peer.ts";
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

/** One request to use a tool, as an answer names it. */
const NAMED = {
  kind: "answerPermission",
  requestId: "req-1",
  toolUseId: "toolu_1",
  fingerprint: "9f2c",
} as const;

type Peer = Awaited<ReturnType<typeof hostPeer>>;
type World = Awaited<ReturnType<typeof startedWorld>>;

/** A pipe seat's launcher, connected and running its program, which has not asked for a line yet. */
async function launcherOf(
  world: World,
  seat: string,
  pid: number,
): Promise<{ readonly peer: Peer; readonly token: string }> {
  const peer = await hostPeer(world);
  peer.verb("pipeSpawn", { seat, provider: "/bin/bash", workDir: "/home/m/x", extraArgs: [] });
  await untilUnread(peer, 1);
  const { token } = okResult(onlyResponse(peer.messages()));
  if (typeof token !== "string") {
    throw new Error("the pipe launch returned no token");
  }
  world.features.pids.run(pid);
  peer.verb("pipeReport", { seat, token, event: "started", pid });
  await untilUnread(peer, 1);
  okResult(onlyResponse(peer.messages()));
  return { peer, token };
}

test("an answer to a request to use a tool reaches only the launcher of its seat, with all it names", async () => {
  const world = await startedWorld({ isCapping: true, lives: createProcessSignalsMemory() });
  try {
    const caller = await hostPeer(world);
    const target = await launcherOf(world, "desk-1", PIPE_PID);
    const sibling = await launcherOf(world, "desk-2", PIPE_PID + 1);
    const capabilities = ["answer-question", "answer-permission"];
    target.peer.verb("pipeInput", { seat: "desk-1", token: target.token, capabilities });
    sibling.peer.verb("pipeInput", { seat: "desk-2", token: sibling.token, capabilities });
    await settled();
    const named = { ...NAMED, decision: "allow" };
    caller.verb("pipeControl", { seat: "desk-1", action: named });
    await untilUnread(target.peer, 1);
    const { control } = okResult(onlyResponse(target.peer.messages()));
    expect(control).toMatchObject(named);
    // The other seat's launcher is handed nothing, and the caller has no receipt before the launcher reports.
    expect(sibling.peer.unreadCount()).toBe(0);
    expect(caller.unreadCount()).toBe(0);

    const receipt = { requestId: "req-1", toolUseId: "toolu_1", behavior: "allow" };
    const controlResult = { id: objectOf(control ?? null).id ?? null, ok: true, ...receipt };
    target.peer.verb("pipeInput", {
      seat: "desk-1",
      token: target.token,
      controlResult,
      isControlReport: true,
    });
    await untilUnread(caller, 1);
    expect(okResult(onlyResponse(caller.messages()))).toEqual({
      seat: "desk-1",
      kind: "answerPermission",
      status: "answered",
      ...receipt,
    });
  } finally {
    await world.server.close();
  }
});

test("an answer that leaves out what it answers, or names no one decision, reaches no launcher", async () => {
  const world = await startedWorld({ isCapping: true, lives: createProcessSignalsMemory() });
  try {
    const caller = await hostPeer(world);
    const seat = "desk-1";
    const { peer: launcher, token } = await launcherOf(world, seat, PIPE_PID);
    launcher.verb("pipeInput", { seat, token, capabilities: ["answer-question", "answer-permission"] });
    await settled();
    const whole = { ...NAMED, decision: "allow" };
    // What is malformed is told at once, while the launcher's ask stays out.
    const unnamed = [
      { kind: "answerPermission", toolUseId: "toolu_1", fingerprint: "9f2c", decision: "allow" },
      { ...whole, toolUseId: "" },
      { ...whole, fingerprint: "   " },
      { ...whole, fingerprint: 12 },
      NAMED,
      { ...whole, decision: "always" },
      { ...whole, message: "why" },
      { ...whole, decision: "deny", message: 7 },
      // What names a request to use a tool makes no answer to a question, whatever else it carries.
      { ...whole, kind: "answerQuestion" },
    ];
    for (const action of unnamed) {
      caller.verb("pipeControl", { seat, action });
      await untilUnread(caller, 1);
      expect(errorOf(onlyResponse(caller.messages())), JSON.stringify(action)).toEqual({
        error: "MALFORMED",
      });
    }
    // The launcher's ask is still its first: nothing was handed to it.
    expect(launcher.unreadCount()).toBe(0);
  } finally {
    await world.server.close();
  }
});

test("a launcher that answers questions only is sent no answer to a request to use a tool", async () => {
  const world = await startedWorld({ isCapping: true, lives: createProcessSignalsMemory() });
  try {
    const caller = await hostPeer(world);
    const seat = "desk-1";
    const { peer: launcher, token } = await launcherOf(world, seat, PIPE_PID);
    launcher.verb("pipeInput", { seat, token, capabilities: ["answer-question"] });
    await settled();

    const action = { ...NAMED, decision: "deny" };
    caller.verb("pipeControl", { seat, action });
    await untilUnread(caller, 1);
    expect(okResult(onlyResponse(caller.messages()))).toEqual({
      seat,
      kind: "answerPermission",
      status: "unsupported",
      reason: "pipe seat desk-1 launcher does not advertise answer-permission",
    });
    // Its ask is handed no command: not the answer, and no question's answer in its place.
    await settled();
    world.clock.advance(PIPE_HOLD_MS);
    await untilUnread(launcher, 1);
    expect(okResult(onlyResponse(launcher.messages()))).toEqual({});
  } finally {
    await world.server.close();
  }
});
