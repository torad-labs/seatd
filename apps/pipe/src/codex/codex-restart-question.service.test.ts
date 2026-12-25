import { expect, test } from "bun:test";
import { waitUntil } from "../acp/_acp-wait.ts";
import {
  AGENT_ID,
  answer,
  BUILD,
  DESK,
  endAgent,
  endCommand,
  leaveAgentWorking,
  leaveCommandRunning,
  questionAfter,
  questionsOf,
  setServers,
  startCommand,
  startedWith,
  TWO,
  terminalsEnded,
  wasWithdrawn,
} from "./_codex-restart-work.ts";
import {
  ask,
  beginTurn,
  closeWorld,
  EXTERNAL,
  endTurn,
  lastCodex,
  openRestartWorld,
  runTurn,
  THREAD_ID,
} from "./_codex-restart-world.ts";

/*
 * A change to a Codex session's connectors while a command still runs, or a subagent still works, that restarting
 * Codex would end: it is made once that ended, or once the person chose to end it.
 */

test("with a command still running the person is asked once, and Wait restarts Codex when it ends", async () => {
  const world = await openRestartWorld();
  await leaveCommandRunning(world);
  const first = lastCodex(world);
  expect(await ask(world, setServers({ desk: DESK }))).toMatchObject({ subtype: "success" });
  const question = await questionAfter(world);
  expect(JSON.stringify(question)).toContain("npm run dev");
  answer(world, question, "Wait");
  // The session goes on meanwhile, on the Codex that runs the command.
  await runTurn(world, "Meanwhile");
  expect(world.started).toHaveLength(1);
  expect(questionsOf(world)).toHaveLength(1);

  endCommand(world);
  await waitUntil(() => world.started.length === 2, "Codex restarted once the command ended");
  expect(first.calls.some((call) => call.method.includes("terminate"))).toBe(false);
  // An answer that comes late, or twice, finds nothing to end.
  answer(world, question, "Restart now");
  expect((await runTurn(world, "Go on")).threadId).toBe(THREAD_ID);
  expect(startedWith(world)).toEqual([["desk", "one"], ["desk"]]);
  await closeWorld(world);
});

test("the question goes when the command ends unanswered, and when the change is taken back", async () => {
  const world = await openRestartWorld();
  await leaveCommandRunning(world);
  await ask(world, setServers({ desk: DESK }));
  const question = await questionAfter(world);
  await ask(world, setServers({ desk: DESK, one: EXTERNAL }));
  await waitUntil(() => wasWithdrawn(world, question), "the question withdrawn with its change");
  expect(world.started).toHaveLength(1);

  await ask(world, setServers({ desk: DESK }));
  const second = await questionAfter(world, question);
  endCommand(world);
  await waitUntil(() => world.started.length === 2, "Codex restarted once the command ended");
  expect(wasWithdrawn(world, second)).toBe(true);
  await closeWorld(world);
});

test("Restart now ends the running command, says so, and makes the change", async () => {
  const world = await openRestartWorld();
  await leaveCommandRunning(world);
  const first = lastCodex(world);
  await ask(world, { subtype: "mcp_toggle", serverName: "one", enabled: false });
  answer(world, await questionAfter(world), "Restart now");
  await waitUntil(() => world.started.length === 2, "Codex restarted");
  expect(first.calls.some((call) => call.method === "thread/backgroundTerminals/terminate")).toBe(true);
  expect(world.emitted.filter((line) => line.subtype === "task_notification")).toHaveLength(1);
  expect((await runTurn(world, "Go on")).threadId).toBe(THREAD_ID);
  expect(startedWith(world)).toEqual([["desk", "one"], ["desk"]]);
  await closeWorld(world);
});

test("Restart now ends only what the question named: with more running since, the person is asked again", async () => {
  const world = await openRestartWorld();
  await leaveCommandRunning(world);
  await ask(world, setServers({ desk: DESK }));
  const first = await questionAfter(world);
  await leaveCommandRunning(world, BUILD);
  const second = await questionAfter(world, first);
  expect(wasWithdrawn(world, first)).toBe(true);
  expect(JSON.stringify(second)).toContain("npm run dev, make release");
  answer(world, first, "Restart now");

  // The same when it was chosen while the turn that starts more still ran.
  await beginTurn(world, "Migrate");
  answer(world, second, "Restart now");
  startCommand(world, { ...BUILD, id: "cmd-3", command: "make migrate", processId: "4444" });
  await endTurn(world);
  const third = await questionAfter(world, second);
  expect(JSON.stringify(third)).toContain("make migrate");
  expect(world.started).toHaveLength(1);
  expect(terminalsEnded(world)).toEqual([]);

  answer(world, third, "Restart now");
  await waitUntil(() => world.started.length === 2, "Codex restarted");
  expect([...terminalsEnded(world)].sort()).toEqual(["4242", "4343", "4444"]);
  await closeWorld(world);
});

test("Wait holds for the change it was chosen for: the same again asks nothing, another or a Reconnect asks", async () => {
  const world = await openRestartWorld();
  await leaveCommandRunning(world);
  await ask(world, setServers({ desk: DESK }));
  const first = await questionAfter(world);
  answer(world, first, "Wait");
  await ask(world, setServers({ desk: DESK }));
  await runTurn(world, "Meanwhile");
  expect(questionsOf(world)).toHaveLength(1);

  await ask(world, setServers({ desk: DESK, two: TWO }));
  const second = await questionAfter(world, first);
  answer(world, second, "Wait");
  await ask(world, { subtype: "mcp_reconnect", serverName: "two" });
  answer(world, await questionAfter(world, second), "Restart now");
  await waitUntil(() => world.started.length === 2, "Codex restarted");
  expect(startedWith(world).at(-1)).toEqual(["desk", "two"]);
  await closeWorld(world);
});

test("a subagent still working after its turn is named in the question, and Codex restarts when it is done", async () => {
  const world = await openRestartWorld();
  await leaveAgentWorking(world, "Rewrite the parser");
  await ask(world, setServers({ desk: DESK }));
  const question = await questionAfter(world);
  expect(JSON.stringify(question)).toContain("a subagent (Rewrite the parser)");
  // What it runs is its own work, which the question already names.
  startCommand(world, { ...BUILD, threadId: AGENT_ID });
  await runTurn(world, "Meanwhile");
  expect(world.started).toHaveLength(1);
  expect(questionsOf(world)).toHaveLength(1);

  endCommand(world, BUILD);
  endAgent(world);
  await waitUntil(() => world.started.length === 2, "Codex restarted once the subagent was done");
  expect(wasWithdrawn(world, question)).toBe(true);
  expect((await runTurn(world, "Go on")).threadId).toBe(THREAD_ID);
  await closeWorld(world);
});

test("Restart now ends a working subagent with the command it runs", async () => {
  const world = await openRestartWorld();
  await leaveAgentWorking(world, "Rewrite the parser");
  startCommand(world, { ...BUILD, threadId: AGENT_ID });
  await ask(world, setServers({ desk: DESK }));
  const running = world.started[0]?.commands;
  answer(world, await questionAfter(world), "Restart now");
  await waitUntil(() => world.started.length === 2, "Codex restarted");
  expect(running?.size).toBe(0);
  await closeWorld(world);
});
