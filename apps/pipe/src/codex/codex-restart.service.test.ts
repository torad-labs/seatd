import { expect, test } from "bun:test";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { THREAD_ID } from "./_codex-restart-fake.ts";
import {
  AGENT_ID,
  agentStep,
  DESK,
  questionAfter,
  questionsOf,
  setServers,
  spawnAgent,
  startedWith,
  TWO,
} from "./_codex-restart-work.ts";
import {
  ask,
  beginTurn,
  closeWorld,
  connectors,
  EXTERNAL,
  endTurn,
  openRestartWorld,
  runTurn,
} from "./_codex-restart-world.ts";

/*
 * What a person's change to a Codex session's connectors does. Codex takes its MCP servers only as it starts, so the
 * change restarts it on the same thread, never during a turn. With something still running that the restart would end,
 * the person is asked: `codex-restart-question.service.test.ts`.
 */

test("connectors added and removed reach Codex on the same thread, and the same list again changes nothing", async () => {
  const world = await openRestartWorld();
  await runTurn(world, "Remember this");
  const added = await ask(world, setServers({ desk: DESK, two: TWO, broken: { type: "http" } }));
  expect(added.response).toMatchObject({
    added: ["two"],
    removed: ["one"],
    errors: { broken: expect.stringContaining('"url" must be') },
  });
  expect(startedWith(world)).toEqual([
    ["desk", "one"],
    ["desk", "two"],
  ]);
  expect(await connectors(world)).toEqual({ desk: "connected", two: "connected" });
  expect((await ask(world, setServers({ desk: DESK, two: TWO }))).response).toMatchObject({
    added: [],
    removed: [],
  });
  const turn = await runTurn(world, "Go on");
  expect(turn.threadId).toBe(THREAD_ID);
  expect(JSON.stringify(turn.input)).not.toContain("Remember this");
  expect(world.started).toHaveLength(2);

  await ask(world, setServers({}));
  expect(startedWith(world).at(-1)).toEqual([]);
  expect(await connectors(world)).toEqual({});
  await closeWorld(world);
});

test("a change during a turn is kept for its end, and one taken back by then restarts nothing", async () => {
  const world = await openRestartWorld();
  await beginTurn(world, "Work");
  await ask(world, setServers({ desk: DESK, one: EXTERNAL, two: TWO }));
  expect(await connectors(world)).toEqual({ desk: "connected", one: "connected", two: "pending" });
  await ask(world, setServers({ desk: DESK, one: EXTERNAL }));
  await endTurn(world);
  await beginTurn(world, "Work more");
  expect(world.started).toHaveLength(1);

  await ask(world, setServers({ desk: DESK, one: EXTERNAL, two: TWO }));
  expect(world.started).toHaveLength(1);
  await endTurn(world);
  await waitUntil(() => world.started.length === 2, "Codex restarted after the turn");
  expect((await runTurn(world, "Use it")).threadId).toBe(THREAD_ID);
  expect(await connectors(world)).toEqual({ desk: "connected", one: "connected", two: "connected" });
  await closeWorld(world);
});

test("Reconnect restarts Codex with the servers it had, and names one the session does not have", async () => {
  const world = await openRestartWorld();
  expect(await ask(world, { subtype: "mcp_reconnect", serverName: "one" })).toMatchObject({
    subtype: "success",
  });
  expect(startedWith(world)).toEqual([
    ["desk", "one"],
    ["desk", "one"],
  ]);
  expect(await connectors(world)).toEqual({ desk: "connected", one: "connected" });
  expect(await ask(world, { subtype: "mcp_reconnect", serverName: "none" })).toMatchObject({
    subtype: "error",
    error: "Server not found: none",
  });
  expect(world.started).toHaveLength(2);
  await closeWorld(world);
});

test("a connector switched off leaves Codex, stays listed as off, and comes back when switched on", async () => {
  const world = await openRestartWorld();
  const toggled = (isOn: boolean): JsonRecord => ({
    subtype: "mcp_toggle",
    serverName: "one",
    enabled: isOn,
  });
  await ask(world, toggled(false));
  expect(await connectors(world)).toEqual({ desk: "connected", one: "disabled" });
  await ask(world, toggled(false));
  await ask(world, toggled(true));
  expect(await connectors(world)).toEqual({ desk: "connected", one: "connected" });
  expect(startedWith(world)).toEqual([["desk", "one"], ["desk"], ["desk", "one"]]);
  await closeWorld(world);
});

test("a Codex that cannot be started again says why, and the next message tries again with the change", async () => {
  const world = await openRestartWorld();
  await runTurn(world, "Hello");
  world.failure = "codex is not installed";
  expect(await ask(world, setServers({ desk: DESK }))).toMatchObject({
    subtype: "error",
    error: "codex is not installed",
  });
  expect(await connectors(world)).toEqual({ desk: "connected" });
  world.failure = undefined;
  expect((await runTurn(world, "Go on")).threadId).toBe(THREAD_ID);
  expect(startedWith(world)).toEqual([["desk", "one"], ["desk"]]);
  await closeWorld(world);
});

test("a subagent that was never spawned, or was ended before it started, keeps no restart waiting", async () => {
  const spawn = {
    type: "collabAgentToolCall",
    tool: "spawnAgent",
    status: "completed",
    prompt: "Rewrite the parser",
    receiverThreadIds: [AGENT_ID],
  };
  const told = { type: "subAgentActivity", agentThreadId: AGENT_ID, agentPath: "/root/parser" };
  const started = { ...told, kind: "started" };
  for (const steps of [
    [{ ...spawn, status: "failed" }],
    [{ ...spawn, status: "interrupted" }],
    [spawn, { ...spawn, tool: "closeAgent", prompt: null }],
    [started, { ...told, kind: "interrupted" }],
    [started, { ...told, kind: "completed" }],
  ]) {
    const world = await openRestartWorld();
    await beginTurn(world, "Delegate");
    for (const step of steps) {
      agentStep(world, step);
    }
    await ask(world, setServers({ desk: DESK }));
    await endTurn(world);
    await waitUntil(() => world.started.length === 2, "Codex restarted");
    expect(questionsOf(world), JSON.stringify(steps)).toEqual([]);
    await closeWorld(world);
  }
});

test("a subagent that could not be closed is still waited for", async () => {
  const world = await openRestartWorld();
  await beginTurn(world, "Delegate");
  spawnAgent(world, "Rewrite the parser");
  const close = { type: "collabAgentToolCall", tool: "closeAgent", receiverThreadIds: [AGENT_ID] };
  agentStep(world, { ...close, status: "failed" });
  await ask(world, setServers({ desk: DESK }));
  await endTurn(world);
  expect(JSON.stringify(await questionAfter(world))).toContain("a subagent (Rewrite the parser)");
  // Another subagent can end it between two turns.
  agentStep(world, { ...close, status: "completed" });
  await waitUntil(() => world.started.length === 2, "Codex restarted");
  await closeWorld(world);
});
