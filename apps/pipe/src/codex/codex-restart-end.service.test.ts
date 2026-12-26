import { expect, test } from "bun:test";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { notice, type RunningCommand, THREAD_ID } from "./_codex-restart-fake.ts";
import {
  AGENT_ID,
  AGENT_TURN,
  answer,
  BUILD,
  DESK,
  leaveAgentWorking,
  leaveCommandRunning,
  questionAfter,
  setServers,
  startCommand,
  startedWith,
  terminalsEnded,
  wasWithdrawn,
} from "./_codex-restart-work.ts";
import {
  ask,
  beginTurn,
  closeWorld,
  endTurn,
  lastCodex,
  openRestartWorld,
  type RestartWorld,
  runTurn,
} from "./_codex-restart-world.ts";
import { gate } from "./_codex-send-now-world.ts";

/*
 * What the person's "Restart now" does with what Codex still runs, and what they are told of it. Codex's app-server and
 * the host's processes are the fakes at the edge.
 */

const A_WHILE_MS = 5;
const NAMED_AS_LEFT = /make release.*is still running/u;
const LEFT_ROW = `${THREAD_ID}/task-4242`;
const AGENT_BUILD: RunningCommand = { ...BUILD, threadId: AGENT_ID, turnId: AGENT_TURN };

/** Changes the connectors, answers the question about it with "Restart now", and waits until Codex was restarted. */
async function restartNow(world: RestartWorld): Promise<void> {
  await ask(world, setServers({ desk: DESK }));
  answer(world, await questionAfter(world), "Restart now");
  await waitUntil(() => world.started.length === 2, "Codex restarted");
}

/** What the person was told of the background row `id` after it was shown. */
function toldOf(world: RestartWorld, id: string): readonly JsonRecord[] {
  return world.emitted.filter(
    (line) =>
      line.task_id === id && (line.subtype === "task_notification" || line.subtype === "task_progress"),
  );
}

function rowsLeft(world: RestartWorld): unknown {
  return world.emitted.findLast((line) => line.subtype === "background_tasks_changed")?.tasks;
}

function warningsOf(world: RestartWorld): readonly (string | undefined)[] {
  return world.emitted
    .filter((line) => line.subtype === "informational" && line.level === "warning")
    .map((line) => stringField(line, "content"));
}

/** The ids of the commands the first Codex still ran when it was let go. */
function outlivingFirst(world: RestartWorld): readonly string[] {
  return [...(world.started[0]?.commands.values() ?? [])].map(({ id }) => id);
}

test("Restart now ends the running command, and its row says once what was seen of it", async () => {
  for (const [end, told] of [
    ["ended", { subtype: "task_notification", status: "stopped" }],
    ["refused", { subtype: "task_notification", status: "completed" }],
    ["running", { subtype: "task_progress", summary: expect.stringContaining("is still running") }],
  ] as const) {
    const world = await openRestartWorld();
    world.terminalEnd = end;
    await leaveCommandRunning(world);
    await restartNow(world);
    expect(terminalsEnded(world), end).toEqual(["4242"]);
    expect(toldOf(world, LEFT_ROW), end).toMatchObject([told]);
    expect(rowsLeft(world), end).toEqual([]);
    // What it printed can still be read, though the Codex that ran it is gone.
    const output = wireObject([
      ["subtype", "get_task_output"],
      ["task_id", LEFT_ROW],
    ]);
    expect(await ask(world, output), end).toMatchObject({ subtype: "success" });
    expect((await runTurn(world, "Go on")).threadId, end).toBe(THREAD_ID);
    expect(startedWith(world), end).toEqual([["desk", "one"], ["desk"]]);
    await closeWorld(world);
  }
});

test("Restart now stops a working subagent, which then starts nothing after the command it ran", async () => {
  const world = await openRestartWorld();
  await leaveAgentWorking(world, "Rewrite the parser");
  startCommand(world, AGENT_BUILD);
  world.next = (): RunningCommand => ({ ...AGENT_BUILD, id: "cmd-3", processId: "4444" });
  await restartNow(world);
  expect(outlivingFirst(world)).toEqual([]);
  expect(terminalsEnded(world)).toEqual(["4343"]);
  expect(warningsOf(world)).toEqual([]);
  await closeWorld(world);
});

test("a subagent's command that could not be ended is named to the person", async () => {
  const world = await openRestartWorld();
  world.terminalEnd = "running";
  await leaveAgentWorking(world, "Rewrite the parser");
  startCommand(world, AGENT_BUILD);
  await restartNow(world);
  expect(warningsOf(world)).toEqual([expect.stringMatching(NAMED_AS_LEFT)]);
  await closeWorld(world);
});

test("a Codex that goes while its commands are ended is not said to have answered, and each is told to the person", async () => {
  const world = await openRestartWorld();
  world.terminalEnd = "lost";
  await leaveCommandRunning(world);
  await leaveAgentWorking(world, "Rewrite the parser");
  startCommand(world, AGENT_BUILD);
  await restartNow(world);
  const unseen = expect.stringContaining("could not be seen to be gone");
  expect(toldOf(world, LEFT_ROW)).toMatchObject([{ subtype: "task_progress", summary: unseen }]);
  expect(rowsLeft(world)).toEqual([]);
  expect(warningsOf(world)).toEqual([unseen]);
  expect(warningsOf(world)[0]).toContain(BUILD.command);
  expect((await runTurn(world, "Go on")).threadId).toBe(THREAD_ID);
  await closeWorld(world);
});

test("a command that starts while another is ended is ended too, and a Codex that never stops is closed", async () => {
  const world = await openRestartWorld();
  await leaveCommandRunning(world);
  world.next = ({ id }: RunningCommand): RunningCommand | undefined => {
    if (id === BUILD.id) {
      return undefined;
    }
    return BUILD;
  };
  await restartNow(world);
  expect(outlivingFirst(world)).toEqual([]);
  expect(warningsOf(world)).toEqual([]);
  await closeWorld(world);

  const endless = await openRestartWorld();
  await leaveCommandRunning(endless);
  let started = 0;
  endless.next = (): RunningCommand => {
    started += 1;
    return { ...BUILD, id: `more-${started}`, command: `more ${started}`, processId: `more-${started}` };
  };
  await restartNow(endless);
  expect(outlivingFirst(endless)).toEqual([`more-${started}`]);
  expect(warningsOf(endless)).toEqual([expect.stringContaining(`more ${started}`)]);
  await closeWorld(endless);
});

test("a subagent's open approval goes with the Codex that asked, which is told no", async () => {
  const world = await openRestartWorld();
  await leaveAgentWorking(world, "Rewrite the parser");
  const first = lastCodex(world);
  const approval = { threadId: AGENT_ID, turnId: AGENT_TURN, itemId: "cmd-9", command: "rm -r build" };
  first.emit({ ...notice("item/commandExecution/requestApproval", approval), id: 71 });
  const cardOf = (): JsonRecord | undefined =>
    world.emitted.find((line) => JSON.stringify(recordField(line, "request") ?? {}).includes("rm -r build"));
  await waitUntil(() => cardOf() !== undefined, "the approval shown");
  await restartNow(world);
  expect(wasWithdrawn(world, cardOf() ?? {})).toBe(true);
  expect(first.replies).toContainEqual({ id: 71, result: { decision: "decline" } });
  await closeWorld(world);
});

test("Codex is closed before the transcript is written, so nothing starts meanwhile, and the next opens after it", async () => {
  const world = await openRestartWorld();
  const writing = gate();
  world.writing = writing;
  await beginTurn(world, "Work");
  await ask(world, setServers({ desk: DESK }));
  expect(writing.isReached()).toBe(true);
  await endTurn(world);
  await lastCodex(world).connection.exited;
  await Bun.sleep(A_WHILE_MS);
  expect(world.started).toHaveLength(1);
  writing.open();
  await waitUntil(() => world.started.length === 2, "Codex restarted");
  await closeWorld(world);
});
