import { expect, test } from "bun:test";
import { waitUntil } from "../acp/_acp-wait.ts";
import { claudeStreamAdapter } from "../adapters-v2/claude-stream-adapter.service.ts";
import { observe } from "../adapters-v2/pipe-adapter.contract.ts";
import { THREAD_ID } from "./_codex-restart-fake.ts";
import {
  AGENT_ID,
  AGENT_TURN,
  answer,
  BUILD,
  DESK,
  endAgent,
  endCommand,
  giveAgent,
  leaveAgentWorking,
  leaveCommandRunning,
  questionAfter,
  questionsOf,
  setServers,
  spawnAgent,
  startAgentTurn,
  startCommand,
  startedWith,
  stoppedTurns,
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
} from "./_codex-restart-world.ts";

/*
 * A change to a Codex session's connectors while a command still runs, or a subagent still works, that restarting
 * Codex would end: it is made once that ended, or once the person chose to end it. How what runs is then ended is
 * `codex-restart-end.service.test.ts`.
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
  startCommand(world, { ...BUILD, threadId: AGENT_ID, turnId: AGENT_TURN });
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

test("Restart now never ends what a subagent was given to do after the question was asked", async () => {
  const world = await openRestartWorld();
  await leaveAgentWorking(world, "Rewrite the parser");
  await ask(world, setServers({ desk: DESK }));
  const first = await questionAfter(world);
  await beginTurn(world, "Meanwhile");
  endAgent(world);
  giveAgent(world, "Deploy the release", "agent-turn-2");
  await endTurn(world);
  const second = await questionAfter(world, first);
  expect(wasWithdrawn(world, first)).toBe(true);
  expect(JSON.stringify(second)).toContain("a subagent (Deploy the release)");
  answer(world, first, "Restart now");

  // The same when it was chosen while the turn that gives it more to do still ran.
  await beginTurn(world, "And then");
  answer(world, second, "Restart now");
  endAgent(world, "agent-turn-2");
  giveAgent(world, "Publish the notes", "agent-turn-3");
  await endTurn(world);
  const third = await questionAfter(world, second);
  expect(JSON.stringify(third)).toContain("a subagent (Publish the notes)");
  expect(world.started).toHaveLength(1);
  expect(stoppedTurns(world)).toEqual([]);

  answer(world, third, "Restart now");
  await waitUntil(() => world.started.length === 2, "Codex restarted");
  expect(stoppedTurns(world)).toEqual(["agent-turn-3"]);
  await closeWorld(world);
});

test("a subagent that was spawned and has not started its turn yet is asked about, and waited for", async () => {
  const world = await openRestartWorld();
  await beginTurn(world, "Delegate");
  spawnAgent(world, "Rewrite the parser");
  await ask(world, setServers({ desk: DESK }));
  await endTurn(world);
  const question = await questionAfter(world);
  expect(JSON.stringify(question)).toContain("a subagent (Rewrite the parser)");
  expect(world.started).toHaveLength(1);

  startAgentTurn(world);
  endAgent(world);
  await waitUntil(() => world.started.length === 2, "Codex restarted once the subagent was done");
  await closeWorld(world);
});

test("a subagent whose turn was over before Codex said it was spawned keeps nothing waiting", async () => {
  const world = await openRestartWorld();
  await beginTurn(world, "Delegate");
  startAgentTurn(world);
  endAgent(world);
  spawnAgent(world, "Rewrite the parser");
  await endTurn(world);
  await ask(world, setServers({ desk: DESK }));
  await waitUntil(() => world.started.length === 2, "Codex restarted");
  expect(questionsOf(world)).toEqual([]);
  await closeWorld(world);
});

test("a command a subagent left running from an earlier turn is named beside what it does now", async () => {
  const world = await openRestartWorld();
  await leaveAgentWorking(world, "Rewrite the parser");
  startCommand(world, { ...BUILD, threadId: AGENT_ID, turnId: AGENT_TURN });
  await beginTurn(world, "Meanwhile");
  endAgent(world);
  giveAgent(world, "Deploy the release", "agent-turn-2");
  await endTurn(world);
  await ask(world, setServers({ desk: DESK }));
  const question = JSON.stringify(await questionAfter(world));
  expect(question).toContain("make release");
  expect(question).toContain("a subagent (Deploy the release)");
  await closeWorld(world);
});

test("a note beside the choice changes nothing of it: Restart now restarts, and Wait waits", async () => {
  const world = await openRestartWorld();
  await leaveCommandRunning(world);
  await ask(world, setServers({ desk: DESK }));
  const first = await questionAfter(world);
  answer(world, first, { label: "Wait", notes: "Restart now" });
  await runTurn(world, "Meanwhile");
  expect(world.started).toHaveLength(1);

  await ask(world, setServers({ desk: DESK, two: TWO }));
  answer(world, await questionAfter(world, first), { label: "Restart now", notes: "go ahead" });
  await waitUntil(() => world.started.length === 2, "Codex restarted");
  expect(terminalsEnded(world)).toEqual(["4242"]);
  await closeWorld(world);
});

test("a program that drives the session keeps the question through the turn that comes meanwhile, and answers it", async () => {
  const world = await openRestartWorld();
  await leaveCommandRunning(world);
  await ask(world, setServers({ desk: DESK }));
  await questionAfter(world);
  await runTurn(world, "Meanwhile");
  const adapter = claudeStreamAdapter("owner", "codex");
  await adapter.driver.initialize(1);
  const facts = await observe(adapter, world.emitted.map((line) => `${JSON.stringify(line)}\n`).join(""));
  expect(facts.map(({ name }) => name)).not.toContain("promptSettled");
  const prompt = facts.find(({ name }) => name === "promptOpened")?.payload;
  const input = JSON.parse(JSON.stringify(prompt?.input));
  const payload = {
    native: prompt?.native,
    call: prompt?.call,
    prompt: prompt?.prompt,
    answers: { [input.questions[0].question]: "Restart now" },
  };
  const action = { generation: 1, id: "answer", actor: "owner", name: "question", payload };
  const answered = await adapter.driver.act(action);
  expect(answered.outcome).toBe("accepted");
  for (const line of answered.input) {
    world.stdin.push(JSON.parse(line));
  }
  await waitUntil(() => world.started.length === 2, "Codex restarted");
  await closeWorld(world);
});
