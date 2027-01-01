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

test("an answer to a request to use a tool reaches only the launcher of its seat, with all it names", async () => {
  const world = await startedWorld({ isCapping: true, lives: createProcessSignalsMemory() });
  try {
    const caller = await hostPeer(world);
    const launchers = new Map<string, { readonly peer: Awaited<ReturnType<typeof hostPeer>>; token: string }>();
    for (const [seat, pid] of [
      ["desk-1", PIPE_PID],
      ["desk-2", PIPE_PID + 1],
    ] as const) {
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
      launchers.set(seat, { peer, token });
    }
    const named = { requestId: "req-1", toolUseId: "toolu_1", fingerprint: "9f2c", decision: "allow" };
    const capabilities = ["answer-question", "answer-permission"];
    for (const [seat, { peer, token }] of launchers) {
      peer.verb("pipeInput", { seat, token, capabilities });
    }
    await settled();
    caller.verb("pipeControl", { seat: "desk-1", action: { kind: "answerPermission", ...named } });
    const target = launchers.get("desk-1");
    const sibling = launchers.get("desk-2");
    if (target === undefined || sibling === undefined) {
      throw new Error("a launcher is missing");
    }
    await untilUnread(target.peer, 1);
    const { control } = okResult(onlyResponse(target.peer.messages()));
    expect(control).toMatchObject({ kind: "answerPermission", ...named });
    // The other seat's launcher is handed nothing, and the caller has no receipt before the launcher reports.
    expect(sibling.peer.unreadCount()).toBe(0);
    expect(caller.unreadCount()).toBe(0);

    const receipt = { requestId: "req-1", toolUseId: "toolu_1", behavior: "allow" };
    const controlResult = { id: objectOf(control ?? null).id ?? null, ok: true, ...receipt };
    target.peer.verb("pipeInput", { seat: "desk-1", token: target.token, controlResult, isControlReport: true });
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

test("a launcher that answers questions only is sent no answer to a request to use a tool", async () => {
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
    launcher.verb("pipeInput", { seat, token, capabilities: ["answer-question"] });
    await settled();

    const action = { kind: "answerPermission", requestId: "r", toolUseId: "t", fingerprint: "f", decision: "deny" };
    // An answer that leaves out what it answers is no answer, to any launcher.
    caller.verb("pipeControl", { seat, action: { ...action, fingerprint: "" } });
    await untilUnread(caller, 1);
    expect(errorOf(onlyResponse(caller.messages()))).toEqual({ error: "MALFORMED" });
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
