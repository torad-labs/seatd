import { expect, test } from "bun:test";
import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import {
  POLL_MS,
  spawnForReview,
  subagentFixture,
  waitFor,
  writeReview,
} from "./_acp-subagent-watch-scene.ts";
import type { JsonRecord, SubagentStepEvent } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { wireObject } from "./acp-json.policy.ts";
import { createSubagentWatchPort } from "./acp-subagent-watch.adapter.ts";
import { createTurnDrawer } from "./acp-turn.service.ts";

/*
 * Integration test for `acp-subagent-watch.adapter.ts`: verifies real-time discovery and byte-offset tailing
 * of a subagent's `transcript.jsonl` under a temporary brain directory.
 */

const DISCOVERY_TIMEOUT_MS = 60;

test("discovers a newly spawned subagent transcript by prompt and tails appended PLANNER_RESPONSE lines", async () => {
  await using fixture = subagentFixture();
  const brainRoot = fixtureBrainOf(fixture.home);
  const subDir = `${brainRoot}/sub-conv-1/.system_generated/logs`;
  const transcriptPath = `${subDir}/transcript.jsonl`;
  const firstLine = `${JSON.stringify({ type: "USER_INPUT", content: "Audit the ACP bridge adapters" })}\n`;
  await Bun.write(transcriptPath, firstLine);

  const steps: SubagentStepEvent[] = [];
  const port = createSubagentWatchPort(createTranslatorAgyState(fixture.home, "session"), {
    pollMs: POLL_MS,
  });
  const watcher = port.watch({
    taskId: "sub-task-1",
    prompt: "Audit the ACP bridge adapters",
    parentSessionId: "parent-conv-0",
    mcpServerNames: () => [],
    onStep: (step: SubagentStepEvent): void => {
      steps.push(step);
    },
  });
  const secondLine = `${JSON.stringify(
    wireObject([
      ["type", "PLANNER_RESPONSE"],
      ["tool_calls", [{ name: "read_file", arguments: wireObject([["Path", "/repo/bridge.ts"]]) }]],
    ]),
  )}\n`;
  await Bun.write(transcriptPath, `${firstLine}${secondLine}`);
  await waitFor(() => steps.length > 0);
  watcher.stop();

  expect(steps).toHaveLength(1);
  expect(steps[0]?.summary).toBe("Read bridge.ts");
  expect(steps[0]?.toolCards[0]?.name).toBe("Read");
});

test("discovers real agy SYSTEM_MESSAGE subagent transcripts and reports discovered conversationId", async () => {
  await using fixture = subagentFixture();
  const brainRoot = fixtureBrainOf(fixture.home);
  const subConvId = "e4dc6e80-9057-4747-8077-a50771ba0b00";
  const transcriptPath = `${brainRoot}/${subConvId}/.system_generated/logs/transcript.jsonl`;
  const systemLine = `${JSON.stringify({
    type: "SYSTEM_MESSAGE",
    source: "SYSTEM",
    content:
      "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-22T21:07:07Z sender=parent-conv-9 priority=MESSAGE_PRIORITY_HIGH content=Audit the final diff carefully\n</SYSTEM_MESSAGE>",
  })}\n`;
  await Bun.write(transcriptPath, systemLine);

  const steps: SubagentStepEvent[] = [];
  let discoveredId: string | undefined;
  const port = createSubagentWatchPort(createTranslatorAgyState(fixture.home, "session"), {
    pollMs: POLL_MS,
  });
  const watcher = port.watch({
    taskId: "sub-task-sys",
    prompt: "Audit the final diff carefully",
    parentSessionId: "parent-conv-9",
    mcpServerNames: () => [],
    onConversationId: (conversationId: string): void => {
      discoveredId = conversationId;
    },
    onStep: (step: SubagentStepEvent): void => {
      steps.push(step);
    },
  });
  const stepLine = `${JSON.stringify({ type: "PLANNER_RESPONSE", thinking: "Checking diff hunks" })}\n`;
  await Bun.write(transcriptPath, `${systemLine}${stepLine}`);
  await waitFor(() => discoveredId !== undefined && steps.length > 0);
  watcher.stop();

  expect(discoveredId).toBe(subConvId);
  expect(steps[0]?.summary).toBe("Checking diff hunks");
});

test("skips claimed transcripts and overrides discovered paths on authoritative bind", async () => {
  await using fixture = subagentFixture();
  const brainRoot = fixtureBrainOf(fixture.home);
  const samePrompt = "Run identical review checklist on module";
  const header = `${JSON.stringify({ type: "USER_INPUT", content: samePrompt })}\n`;
  await Bun.write(
    `${brainRoot}/sub-old/.system_generated/logs/transcript.jsonl`,
    `${header}${JSON.stringify({ type: "PLANNER_RESPONSE", thinking: "Old step" })}\n`,
  );
  await Bun.sleep(POLL_MS);
  await Bun.write(
    `${brainRoot}/sub-new/.system_generated/logs/transcript.jsonl`,
    `${header}${JSON.stringify({ type: "PLANNER_RESPONSE", thinking: "New step" })}\n`,
  );
  await Bun.write(
    `${brainRoot}/sub-real/.system_generated/logs/transcript.jsonl`,
    `${JSON.stringify({ type: "USER_INPUT", content: "Authoritative run" })}\n${JSON.stringify({
      type: "PLANNER_RESPONSE",
      thinking: "Authoritative step",
    })}\n`,
  );

  const claimed = new Set<string>(["sub-old"]);
  const discovered: string[] = [];
  const steps: SubagentStepEvent[] = [];
  const watcher = createSubagentWatchPort(createTranslatorAgyState(fixture.home, "session"), {
    pollMs: POLL_MS,
  }).watch({
    taskId: "sub-2",
    prompt: samePrompt,
    parentSessionId: "parent-0",
    mcpServerNames: () => [],
    isConversationClaimed: (id: string): boolean => claimed.has(id),
    onConversationId: (id: string): void => {
      discovered.push(id);
    },
    onStep: (step: SubagentStepEvent): void => {
      steps.push(step);
    },
  });
  await waitFor(() => discovered.includes("sub-new") && steps.some((s) => s.summary === "New step"));
  watcher.bindConversationId("sub-real");
  await waitFor(() => steps.some((s) => s.summary === "Authoritative step"));
  watcher.stop();

  expect(discovered).toEqual(["sub-new"]);
  expect(steps.map((step) => step.summary)).toContain("Authoritative step");
});

test("stops polling and signals timeout when no matching subagent transcript appears", async () => {
  await using fixture = subagentFixture();
  const brainRoot = fixtureBrainOf(fixture.home);
  await Bun.write(`${brainRoot}/unrelated/.system_generated/logs/transcript.jsonl`, "");
  let hasTimedOut = false;
  const watcher = createSubagentWatchPort(createTranslatorAgyState(fixture.home, "session"), {
    pollMs: POLL_MS,
    discoveryTimeoutMs: DISCOVERY_TIMEOUT_MS,
  }).watch({
    taskId: "sub-missing",
    prompt: "Never spawned anywhere",
    parentSessionId: "parent-0",
    mcpServerNames: () => [],
    onDiscoveryTimeout: (): void => {
      hasTimedOut = true;
    },
    onStep: (): void => undefined,
  });
  await waitFor(() => hasTimedOut);
  watcher.stop();
  expect(hasTimedOut).toBe(true);
});

test("a transcript claimed by a sibling no longer draws progress under its tentative row", async () => {
  await using fixture = subagentFixture();
  const brain = fixtureBrainOf(fixture.home);
  const sibling = "22222222-2222-4222-8222-222222222222";
  const frames: JsonRecord[] = [];
  const rowsFor = (summary: string): unknown[] =>
    frames
      .filter((line) => line.subtype === "task_progress" && line.summary === summary)
      .map((line) => line.task_id);
  const drawer = createTurnDrawer({
    owner: { sessionId: "desk", cwd: "/repo", version: "1", entrypoint: "claude-desktop" },
    parentSessionId: "parent",
    now: Date.now,
    uuid: () => crypto.randomUUID(),
    writeLine: (line: JsonRecord): void => {
      frames.push(line);
    },
    transcript: { readExisting: () => Promise.resolve(undefined), appendLine: () => Promise.resolve() },
    subagentWatch: createSubagentWatchPort(createTranslatorAgyState(fixture.home, "session"), {
      pollMs: POLL_MS,
    }),
  });
  try {
    await writeReview(brain, sibling, "Tentative");
    drawer.beginTurn({ model: "test", isSilent: false });
    drawer.onUpdate(spawnForReview("a"), "acp");
    await waitFor(() => rowsFor("Tentative").length > 0);
    const [first] = rowsFor("Tentative");
    expect(first).toBeString();
    drawer.onUpdate(spawnForReview("b"), "acp");
    drawer.onUpdate(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "b",
        status: "in_progress",
        rawOutput: { conversationId: sibling },
      },
      "acp",
    );
    await waitFor(() => rowsFor("Tentative").length === 2);
    const [, second] = rowsFor("Tentative");
    expect(second).toBeString();
    expect(second).not.toBe(first);
    await writeReview(brain, sibling, "Tentative", "Sibling only");
    await writeReview(brain, "own", "Own work");
    await waitFor(() => rowsFor("Own work").length > 0 && rowsFor("Sibling only").length > 0);
    expect(rowsFor("Sibling only")).toEqual([second]);
    expect(rowsFor("Own work")).toEqual([first]);
  } finally {
    drawer.close();
  }
});

test("a watcher whose search gave up still follows the conversation named afterward, from its start", async () => {
  await using fixture = subagentFixture();
  const brain = fixtureBrainOf(fixture.home);
  const steps: SubagentStepEvent[] = [];
  let timeouts = 0;
  const watcher = createSubagentWatchPort(createTranslatorAgyState(fixture.home, "session"), {
    pollMs: POLL_MS,
    discoveryTimeoutMs: DISCOVERY_TIMEOUT_MS,
  }).watch({
    taskId: "sub-late",
    prompt: "Never spawned anywhere",
    parentSessionId: "parent-0",
    mcpServerNames: () => [],
    onDiscoveryTimeout: (): void => {
      timeouts += 1;
    },
    onStep: (step: SubagentStepEvent): void => {
      steps.push(step);
    },
  });
  await waitFor(() => timeouts > 0);
  await writeReview(brain, "late-name", "Late step");
  watcher.bindConversationId("late-name");
  await waitFor(() => steps.length > 0);
  // Losing the name to a sibling does not start a search again, nor say the search gave up a second time.
  watcher.bindConversationId(undefined);
  await Bun.sleep(DISCOVERY_TIMEOUT_MS * 2);
  watcher.stop();

  expect(steps.map((step) => step.summary)).toEqual(["Late step"]);
  expect(timeouts).toBe(1);
});
