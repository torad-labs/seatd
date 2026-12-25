import { expect, test } from "bun:test";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import {
  ask,
  beginTurn,
  closeWorld,
  connectors,
  EXTERNAL,
  endCommand,
  endTurn,
  lastCodex,
  leaveCommandRunning,
  openRestartWorld,
  type RestartWorld,
  runTurn,
  THREAD_ID,
} from "./_codex-restart-world.ts";

/*
 * What a person's change to a Codex session's connectors does. Codex takes its MCP servers only as it starts, so the
 * change restarts it on the same thread once nothing it runs would be lost: never during a turn, and with a command
 * still running only once that ended or the person chose to end it.
 */

const DESK = { type: "sdk", name: "desk" };
const TWO = { type: "http", url: "http://127.0.0.1:9/mcp" };

function setServers(servers: JsonRecord): JsonRecord {
  return { subtype: "mcp_set_servers", servers };
}

function startedWith(world: RestartWorld): readonly (readonly string[])[] {
  return world.started.map(({ servers }) => [...servers].sort());
}

function questionsOf(world: RestartWorld): readonly JsonRecord[] {
  return world.emitted.filter(
    (line) => stringField(recordField(line, "request"), "tool_name") === "AskUserQuestion",
  );
}

async function questionOf(world: RestartWorld): Promise<JsonRecord> {
  await waitUntil(() => questionsOf(world).length === 1, "the person asked");
  return questionsOf(world)[0] ?? {};
}

function answer(world: RestartWorld, question: JsonRecord, label: string): void {
  const input = recordField(recordField(question, "request"), "input");
  const [first] = arrayField(input, "questions").filter(isJsonRecord);
  const answers = { [stringField(first, "question") ?? ""]: label };
  world.stdin.push({
    type: "control_response",
    response: {
      subtype: "success",
      ...wireObject([["request_id", question.request_id]]),
      response: { behavior: "allow", updatedInput: { ...input, answers } },
    },
  });
}

function wasWithdrawn(world: RestartWorld, question: JsonRecord): boolean {
  return world.emitted.some(
    (line) => line.type === "control_cancel_request" && line.request_id === question.request_id,
  );
}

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

test("with a command still running the person is asked once, and Wait restarts Codex when it ends", async () => {
  const world = await openRestartWorld();
  await leaveCommandRunning(world);
  const first = lastCodex(world);
  expect(await ask(world, setServers({ desk: DESK }))).toMatchObject({ subtype: "success" });
  const question = await questionOf(world);
  expect(JSON.stringify(question)).toContain("npm run dev");
  answer(world, question, "Wait");
  // The session goes on meanwhile, on the Codex that runs the command.
  await runTurn(world, "Meanwhile");
  expect(world.started).toHaveLength(1);
  expect(questionsOf(world)).toHaveLength(1);

  endCommand(first);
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
  const question = await questionOf(world);
  await ask(world, setServers({ desk: DESK, one: EXTERNAL }));
  await waitUntil(() => wasWithdrawn(world, question), "the question withdrawn with its change");
  expect(world.started).toHaveLength(1);

  await ask(world, setServers({ desk: DESK }));
  await waitUntil(() => questionsOf(world).length === 2, "asked for the new change");
  const second = questionsOf(world)[1] ?? {};
  endCommand(lastCodex(world));
  await waitUntil(() => world.started.length === 2, "Codex restarted once the command ended");
  expect(wasWithdrawn(world, second)).toBe(true);
  await closeWorld(world);
});

test("Restart now ends the running command, says so, and makes the change", async () => {
  const world = await openRestartWorld();
  await leaveCommandRunning(world);
  const first = lastCodex(world);
  await ask(world, { subtype: "mcp_toggle", serverName: "one", enabled: false });
  answer(world, await questionOf(world), "Restart now");
  await waitUntil(() => world.started.length === 2, "Codex restarted");
  expect(first.calls.some((call) => call.method === "thread/backgroundTerminals/terminate")).toBe(true);
  expect(world.emitted.filter((line) => line.subtype === "task_notification")).toHaveLength(1);
  expect((await runTurn(world, "Go on")).threadId).toBe(THREAD_ID);
  expect(startedWith(world)).toEqual([["desk", "one"], ["desk"]]);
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
