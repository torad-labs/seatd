import { afterAll, expect, test } from "bun:test";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { peerMessage, receivePeerReceipt, sendPeerLines } from "./_acp-peer-scene.ts";
import {
  holdNextMessages,
  type SceneOptions,
  startPeerSession,
  TURN_END,
} from "./_acp-peer-session-scene.ts";
import { readStepOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/** How long a busy-record write is held to show the shutdown waits for it. */
const HELD_WRITE_MS = 100;
/** Longer than the 5 s after which the pipe once dropped a peer message still waiting for its turn. */
const LONG_WAIT_MS = 5200;
const LONG_TEST_MS = 30_000;

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => Bun.$`rm -rf ${root}`.quiet()));
});

function startSession(options: SceneOptions): ReturnType<typeof startPeerSession> {
  return startPeerSession(process.pid, {
    ...options,
    trackRoot: (root: string): void => {
      roots.push(root);
    },
  });
}

const TOOL_ID = "foreground-build";
const TOOL_ORDER = ["tool_use", "tool_result", "peer"];

function toolAndPeerOrder(lines: readonly JsonRecord[]): readonly string[] {
  return lines.flatMap((line) => {
    if (line.type === "user" && recordField(line, "origin")?.kind === "peer") {
      return ["peer"];
    }
    if (line.type !== "user" && line.type !== "assistant") {
      return [];
    }
    return arrayField(recordField(line, "message"), "content")
      .filter(isJsonRecord)
      .map((block) => block.type)
      .filter((kind) => kind === "tool_use" || kind === "tool_result");
  });
}

function transcriptRecords(lines: readonly string[]): readonly JsonRecord[] {
  return lines.map((line): unknown => JSON.parse(line)).filter(isJsonRecord);
}

function foregroundBuild(): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call",
    toolCallId: TOOL_ID,
    title: "build",
    kind: "execute",
    status: "in_progress",
  });
}

/** What the peer's sender was told, and what Desktop and the disk showed of the peer at each point the tests look. */
interface PeerDuringTool {
  readonly receipt: unknown;
  readonly prompts: number;
  /** Whether Desktop, or the disk, showed the peer while the tool ran. */
  readonly isShownWhileTool: readonly boolean[];
  readonly atToolResult: readonly string[];
  readonly shown: readonly string[];
  readonly onDisk: readonly string[];
}

/**
 * A peer steered in during a foreground tool; with `isWatched`, `agy`'s transcript showed a step in this life, and
 * `agy` reads the peer after the tool's result.
 */
async function steerPeerDuringTool(isWatched: boolean): Promise<PeerDuringTool> {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const transcript = createFakeWakeupWatch();
  const world = await startSession({
    firstPrompt: firstPrompt.promise,
    ...(isWatched && { wakeupWatch: transcript.port }),
  });
  const sender = await receivePeerReceipt(world.root);
  const onDesktop = (): readonly string[] => toolAndPeerOrder(world.harness.emitted);
  let seen: Omit<PeerDuringTool, "onDisk">;
  try {
    world.stdin.push({ type: "user", message: { role: "user", content: "run a command" } });
    await waitUntil(() => world.agy.calls.some((call) => call.method === "prompt"));
    transcript.emit(readStepOf(world.agy, 1));
    world.agy.emit(foregroundBuild());
    await waitUntil(() => world.harness.emitted.some((line) => JSON.stringify(line).includes(TOOL_ID)));
    await sendPeerLines(world.socketPath, [
      world.auth,
      peerMessage(world.root, "steer-busy", "what do you see?"),
      "",
    ]);
    const receipt = await sender.receipt;
    const prompts = world.agy.calls.filter((call) => call.method === "prompt").length;
    const isShownWhileTool = [
      onDesktop(),
      toolAndPeerOrder(transcriptRecords(world.harness.transcriptLines)),
    ].map((order) => order.includes("peer"));
    world.agy.emit(updateOf({ sessionUpdate: "tool_call_update", toolCallId: TOOL_ID, status: "completed" }));
    await waitUntil(() => onDesktop().includes("tool_result"));
    const atToolResult = onDesktop();
    transcript.emit(readStepOf(world.agy, 2));
    await waitUntil(() => onDesktop().includes("peer"));
    seen = { receipt, prompts, isShownWhileTool, atToolResult, shown: onDesktop() };
  } finally {
    sender.close();
    firstPrompt.resolve(TURN_END);
    world.stdin.end();
    await world.running;
  }
  return { ...seen, onDisk: toolAndPeerOrder(transcriptRecords(world.harness.transcriptLines)) };
}

const DELIVERED = wireObject([
  ["status", "delivered"],
  ["orig_msg_id", "steer-busy"],
]);

test("a peer steers immediately but stays behind the foreground tool result on Desktop and disk", async () => {
  const seen = await steerPeerDuringTool(false);

  expect(seen.receipt).toMatchObject(DELIVERED);
  expect([seen.prompts, ...seen.isShownWhileTool]).toEqual([2, false, false]);
  expect([seen.shown, seen.onDisk]).toEqual([TOOL_ORDER, TOOL_ORDER]);
});

test("with agy's reads watched, a peer steered during a foreground tool stays behind its result and agy's read, on Desktop and disk", async () => {
  const seen = await steerPeerDuringTool(true);

  expect(seen.receipt).toMatchObject(DELIVERED);
  expect([seen.prompts, ...seen.isShownWhileTool]).toEqual([2, false, false]);
  expect(seen.atToolResult).not.toContain("peer");
  expect([seen.shown, seen.onDisk]).toEqual([TOOL_ORDER, TOOL_ORDER]);
});

test("a peer steered during a foreground tool whose line cannot be saved is dropped and never reaches agy", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const world = await startSession({
    firstPrompt: firstPrompt.promise,
    isTranscriptBroken: true,
  });
  const sender = await receivePeerReceipt(world.root);
  try {
    world.stdin.push({ type: "user", message: { role: "user", content: "run a command" } });
    await waitUntil(() => world.agy.calls.some((call) => call.method === "prompt"));
    world.agy.emit(foregroundBuild());
    await waitUntil(() => world.harness.emitted.some((line) => JSON.stringify(line).includes(TOOL_ID)));
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "steer-lost", "lost?"), ""]);
    expect(await sender.receipt).toMatchObject(
      wireObject([
        ["status", "dropped"],
        ["orig_msg_id", "steer-lost"],
      ]),
    );
    expect(world.agy.calls.filter((call) => call.method === "prompt")).toHaveLength(1);
  } finally {
    sender.close();
    firstPrompt.resolve(TURN_END);
    world.stdin.end();
    await world.running;
  }
});

test(
  "a peer message behind one sent for later waits for the running turn, then follows it and is delivered once",
  async () => {
    const firstPrompt = Promise.withResolvers<AgentAnswer>();
    const world = await startSession({ firstPrompt: firstPrompt.promise });
    const sender = await receivePeerReceipt(world.root);
    try {
      world.stdin.push({ type: "user", message: { role: "user", content: "hold" } });
      await waitUntil(() => world.agy.calls.some((call) => call.method === "prompt"));
      await holdNextMessages(world);
      await sendPeerLines(world.socketPath, [
        world.auth,
        peerMessage(world.root, "waits", "after the turn"),
        "",
      ]);
      await Bun.sleep(LONG_WAIT_MS);
      expect(sender.received).toEqual([]);
      firstPrompt.resolve(TURN_END);

      expect(await sender.receipt).toMatchObject(
        wireObject([
          ["status", "delivered"],
          ["orig_msg_id", "waits"],
        ]),
      );
      const prompts = world.agy.calls.filter((call) => call.method === "prompt");
      expect(prompts.map((call) => JSON.stringify(call.params.prompt))).toEqual([
        expect.stringContaining("hold"),
        expect.stringContaining("the task for later"),
        expect.stringContaining("after the turn"),
      ]);
      const records = transcriptRecords(world.harness.transcriptLines);
      expect(records.map((line) => line.operation)).not.toContain("remove");
    } finally {
      sender.close();
      firstPrompt.resolve(TURN_END);
      world.stdin.end();
      await world.running;
    }
    expect(sender.received).toHaveLength(1);
  },
  LONG_TEST_MS,
);

test("signal shutdown removes the record after an in-flight busy write", async () => {
  const shutdown = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const world = await startSession({
    shutdown: shutdown.promise,
    beforeBusyWrite: (): Promise<void> => {
      entered.resolve();
      return release.promise;
    },
  });
  try {
    world.stdin.push({ type: "user", message: { role: "user", content: "hold record write" } });
    await entered.promise;
    shutdown.resolve();
    const hasExitedEarly = await Promise.race([
      world.running.then(() => true),
      Bun.sleep(HELD_WRITE_MS).then(() => false),
    ]);
    expect(hasExitedEarly).toBe(false);
  } finally {
    release.resolve();
    world.stdin.end();
    await world.running;
  }
  expect(peerPathExists(world.recordPath)).toBe(false);
  expect(world.agy.calls.some((call) => call.method === "prompt")).toBe(false);
});

test("a human next message and a peer message arriving during a turn both steer immediately without queueing", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const world = await startSession({
    firstPrompt: firstPrompt.promise,
  });
  const sender = await receivePeerReceipt(world.root);
  try {
    world.stdin.push({ type: "user", uuid: "turn-1", message: { role: "user", content: "run a command" } });
    await waitUntil(() => world.agy.calls.some((call) => call.method === "prompt"));
    world.stdin.push({
      type: "user",
      uuid: "human-steered",
      priority: "next",
      message: { role: "user", content: "immediate human follow-up" },
    });
    await sendPeerLines(world.socketPath, [
      world.auth,
      peerMessage(world.root, "peer-after-human", "status check?"),
      "",
    ]);
    expect(await sender.receipt).toMatchObject(
      wireObject([
        ["status", "delivered"],
        ["orig_msg_id", "peer-after-human"],
      ]),
    );
    world.stdin.push(
      controlLine(
        "cancel-human",
        wireObject([
          ["subtype", "cancel_async_message"],
          ["message_uuid", "human-steered"],
        ]),
      ),
    );
    await waitUntil(() => findControlReply(world.harness.emitted, "cancel-human") !== undefined);
    const reply = recordField(
      recordField(findControlReply(world.harness.emitted, "cancel-human"), "response"),
      "response",
    );
    expect(reply?.cancelled).toBe(false);
    const expectedSteeredPrompts = 3;
    const prompts = world.agy.calls.filter((call) => call.method === "prompt");
    expect(prompts).toHaveLength(expectedSteeredPrompts);
    expect(JSON.stringify(prompts[1]?.params.prompt)).toContain("immediate human follow-up");
    expect(JSON.stringify(prompts[2]?.params.prompt)).toContain("status check?");
  } finally {
    sender.close();
    firstPrompt.resolve(TURN_END);
    world.stdin.end();
    await world.running;
  }
});
