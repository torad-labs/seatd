import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import { claudeStreamAdapter } from "../adapters-v2/claude-stream-adapter.service.ts";
import { observe } from "../adapters-v2/pipe-adapter.contract.ts";
import {
  type CodexEventsWorld,
  notifyFrom,
  openCodexWorld,
  resultsOf,
  userLine,
} from "./_codex-events-world.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { TerminalEnd } from "./codex.types.ts";

/*
 * A command that outlives the turn Codex started it in: Codex 0.170.0 ends the turn while the command is still in
 * progress, and says how it ended whenever it does. Only Codex's app-server and the host's processes are fakes.
 */

interface Scene {
  readonly world: CodexEventsWorld;
  readonly task: string;
  say(method: string, params: JsonRecord): void;
}

const COMMAND = { id: "cmd-1", type: "commandExecution", command: "sleep 60", processId: "4242" };

/** Codex names a turn only after it has said all of it, as it may for one that is over at once. */
function sayWholeTurn(server: ReturnType<typeof createFakeCodex>): void {
  notifyFrom(server, "turn/started", { turn: { id: "turn-1" } });
  notifyFrom(server, "item/started", { item: { ...COMMAND, status: "inProgress" } });
  notifyFrom(server, "turn/completed", { turn: { id: "turn-1", status: "completed" } });
}

/** A session whose turn is over while its command runs on. `end` is what is seen of a command asked to stop. */
async function leftRunning(end: TerminalEnd = "ended", isNamedLast = false): Promise<Scene> {
  const server: ReturnType<typeof createFakeCodex> = createFakeCodex((method) => {
    if (method === "turn/start" && isNamedLast) {
      sayWholeTurn(server);
    }
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    if (method === "turn/start") {
      return { kind: "result", result: { turn: { id: "turn-1" } } };
    }
    if (method === "thread/backgroundTerminals/terminate" && end === "refused") {
      notifyFrom(server, "item/completed", { item: { ...COMMAND, status: "completed", exitCode: 0 } });
      return { kind: "result", result: { terminated: false } };
    }
    return { kind: "result", result: { terminated: true } };
  });
  Object.assign(server.connection, {
    endTerminal: async (terminate: () => Promise<boolean>): Promise<TerminalEnd> => {
      if (!(await terminate())) {
        return "refused";
      }
      if (end === "refused") {
        throw new Error("Codex ended nothing and was taken at its word that it had");
      }
      notifyFrom(server, "item/completed", { item: { ...COMMAND, status: "failed", exitCode: -1 } });
      await Bun.sleep(1);
      return end;
    },
  });
  const world = await openCodexWorld([server]);
  world.stdin.push(userLine("u-1", "Start the server"));
  if (!isNamedLast) {
    await waitUntil(() => server.hasStarted("turn-1"), "turn started");
    notifyFrom(server, "item/started", { item: { ...COMMAND, status: "inProgress" } });
    notifyFrom(server, "turn/completed", { turn: { id: "turn-1", status: "completed" } });
  }
  await waitUntil(() => resultsOf(world).length === 1, "turn over");
  const started = world.emitted.filter((line) => line.subtype === "task_started");
  return {
    world,
    task: String(started.at(-1)?.task_id),
    say: (method: string, params: JsonRecord): void => notifyFrom(server, method, params),
  };
}

async function factsOf(world: CodexEventsWorld): Promise<readonly JsonRecord[]> {
  const adapter = claudeStreamAdapter("owner", "codex");
  await adapter.driver.initialize(1);
  const facts = await observe(adapter, world.emitted.map((line) => `${JSON.stringify(line)}\n`).join(""));
  return facts.map(({ name, payload }) => ({ name, ...JSON.parse(JSON.stringify(payload)) }));
}

async function stopped(scene: Scene): Promise<JsonRecord | undefined> {
  const request = wireObject([
    ["subtype", "stop_task"],
    ["task_id", scene.task],
  ]);
  scene.world.stdin.push(controlLine("stop-1", request));
  await waitUntil(() => findControlReply(scene.world.emitted, "stop-1") !== undefined, "stop answered");
  return findControlReply(scene.world.emitted, "stop-1");
}

async function closed({ world }: Scene): Promise<void> {
  world.stdin.end();
  await world.running;
}

test("a command its turn leaves running is a task, which ends as Codex says it did", async () => {
  const scene = await leftRunning();
  const before = await factsOf(scene.world);
  expect(before.filter(({ name }) => name === "taskStarted")).toMatchObject([
    { kind: "background", title: "sleep 60" },
  ]);
  expect(before.some(({ name }) => name === "taskEnded")).toBe(false);
  scene.say("item/completed", { item: { ...COMMAND, status: "completed", aggregatedOutput: "ok" } });
  await waitUntil(
    () => scene.world.emitted.some((line) => line.subtype === "task_notification"),
    "task over",
  );
  expect(await factsOf(scene.world)).toContainEqual(
    expect.objectContaining({ name: "taskEnded", status: "succeeded" }),
  );
  await closed(scene);
});

test("a command is let go by a turn that was over before Codex named it", async () => {
  const scene = await leftRunning("ended", true);
  expect((await factsOf(scene.world)).filter(({ name }) => name === "taskStarted")).toMatchObject([
    { kind: "background", title: "sleep 60" },
  ]);
  await closed(scene);
});

test("a command that ends by itself as it is being stopped ends as Codex says it did", async () => {
  const scene = await leftRunning("refused");
  const error = "stop_task: Codex says the command is no longer running";
  expect(await stopped(scene)).toMatchObject({ response: { subtype: "error", error } });
  const ends = (await factsOf(scene.world)).filter(({ name }) => name === "taskEnded");
  expect(ends).toMatchObject([{ status: "succeeded" }]);
  await closed(scene);
});

test("a stop succeeds once the command's processes are gone, and its task is stopped, not failed", async () => {
  const scene = await leftRunning("ended");
  expect(await stopped(scene)).toMatchObject({ response: { subtype: "success" } });
  const ends = (await factsOf(scene.world)).filter(({ name }) => name === "taskEnded");
  expect(ends).toMatchObject([{ status: "stopped" }]);
  await closed(scene);
});

test.each(["running", "unseen"] as const)(
  "Codex's own word that it ended the command is no success when it is %s",
  async (end) => {
    const scene = await leftRunning(end);
    expect(await stopped(scene)).toMatchObject({ response: { subtype: "error" } });
    expect((await factsOf(scene.world)).some(({ name }) => name === "taskEnded")).toBe(false);
    await closed(scene);
  },
);

test("Codex's plan and settings are told as facts", async () => {
  const scene = await leftRunning();
  scene.say("turn/plan/updated", { plan: [{ step: "Look", status: "inProgress" }] });
  scene.say("thread/settings/updated", { threadSettings: { model: "gpt-6.2", effort: "low" } });
  await waitUntil(() => scene.world.emitted.some((line) => line.seatd_settings !== undefined), "settings");
  const facts = await factsOf(scene.world);
  expect(facts).toContainEqual({
    name: "plan",
    turn: null,
    steps: [{ title: "Look", status: "in_progress" }],
  });
  expect(facts).toContainEqual({ name: "settings", from: "program", model: "gpt-6.2", effort: "low" });
  await closed(scene);
});
