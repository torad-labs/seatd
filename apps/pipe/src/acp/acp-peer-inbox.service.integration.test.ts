import { afterAll, expect, test } from "bun:test";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { controlLine, findControlReply, ROSTER_RESULT } from "./_acp-fake.ts";
import { peerMessage, receivePeerReceipt, sendPeerLines } from "./_acp-peer-scene.ts";
import { type SceneOptions, startPeerSession, TURN_END } from "./_acp-peer-session-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";
import { isJsonRecord, wireObject } from "./acp-json.policy.ts";

const TIMEOUT_MS = 100;
const BLOCKED_MS = 150;

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => Bun.$`rm -rf ${root}`.quiet()));
});

function startSession(options: SceneOptions = {}): ReturnType<typeof startPeerSession> {
  return startPeerSession(process.pid, {
    ...options,
    trackRoot: (root: string): void => {
      roots.push(root);
    },
  });
}

test("daemonless session advertises a working socket before agy opens, queues a peer turn and returns delivered", async () => {
  const world = await startSession();
  const sender = await receivePeerReceipt(world.root);
  try {
    expect(await Bun.file(world.recordPath).json()).toMatchObject({
      messagingSocketPath: world.socketPath,
      peerProtocol: 1,
      name: "peer-test-lead",
      nameSince: expect.any(Number),
      pidDomain: expect.any(String),
      procStart: expect.any(String),
    });
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "m4", "/login"), ""]);
    expect(await sender.receipt).toMatchObject({
      status: "delivered",
      ...wireObject([["orig_msg_id", "m4"]]),
    });
    expect(world.harness.emitted.find((line) => line.type === "user")).toMatchObject({
      origin: wireObject([
        ["kind", "peer"],
        ["msg_id", "m4"],
      ]),
      isReplay: true,
    });
    expect(world.agy.calls.find((call) => call.method === "session/prompt")?.params.prompt).toEqual(
      expect.arrayContaining([
        { type: "text", text: expect.stringContaining(">\n/login\n</cross-session-message>") },
      ]),
    );
  } finally {
    sender.close();
    world.stdin.end();
    await world.running;
  }
  expect(await Bun.file(world.keyPath).exists()).toBe(false);
});

test("the same local skill expands when typed but reaches agy unexpanded through the peer socket", async () => {
  const world = await startSession({ hasLocalSkills: true });
  const sender = await receivePeerReceipt(world.root);
  const invocation = "/budget-review this quarter";
  const expanded = "Review the budget for this quarter";
  try {
    await Bun.write(
      `${world.root}/skills/budget-review/SKILL.md`,
      "---\nname: budget-review\ndescription: Review a budget\n---\nReview the budget for $ARGUMENTS\n",
    );
    world.stdin.push({ type: "user", uuid: "local-skill", message: { role: "user", content: invocation } });
    await waitUntil(() => world.agy.calls.some((call) => call.method === "session/prompt"));
    await sendPeerLines(world.socketPath, [
      world.auth,
      peerMessage(world.root, "peer-skill", invocation),
      "",
    ]);
    expect(await sender.receipt).toMatchObject({
      status: "delivered",
      ...wireObject([["orig_msg_id", "peer-skill"]]),
    });

    const [typed, peer] = world.agy.calls.filter((call) => call.method === "session/prompt");
    expect(typed?.params.prompt).toEqual(
      expect.arrayContaining([{ type: "text", text: expect.stringContaining(expanded) }]),
    );
    expect(peer?.params.prompt).toEqual(
      expect.arrayContaining([
        { type: "text", text: expect.stringContaining(`>\n${invocation}\n</cross-session-message>`) },
      ]),
    );
    expect(JSON.stringify(peer?.params.prompt)).not.toContain(expanded);
  } finally {
    sender.close();
    world.stdin.end();
    await world.running;
  }
});

test("an unusable ACP agent returns dropped rather than acknowledging a queued turn", async () => {
  const world = await startSession({ isUnusable: true });
  const sender = await receivePeerReceipt(world.root);
  try {
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "m6", "hello"), ""]);
    expect(await sender.receipt).toMatchObject({ status: "dropped", ...wireObject([["orig_msg_id", "m6"]]) });
    expect(world.harness.emitted.some((line) => line.type === "result" || line.type === "user")).toBe(false);
  } finally {
    sender.close();
    world.stdin.end();
    await world.running;
  }
});

test("a peer that expires during agent open is never forwarded after that agent becomes ready", async () => {
  const open = Promise.withResolvers<AcpAnswer>();
  const world = await startSession({ open: open.promise, timeoutMs: TIMEOUT_MS });
  const sender = await receivePeerReceipt(world.root);
  try {
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "m7", "too late"), ""]);
    await waitUntil(() => world.agy.calls.some((call) => call.method === "session/new"));
    expect(await sender.receipt).toMatchObject({
      status: "dropped",
      ...wireObject([["status_detail", "session did not accept message in time"]]),
    });
  } finally {
    sender.close();
    open.resolve({ kind: "result", result: ROSTER_RESULT });
    world.stdin.end();
    await world.running;
  }
  expect(world.agy.calls.some((call) => call.method === "session/prompt")).toBe(false);
  expect(world.harness.emitted.some((line) => line.type === "user")).toBe(false);
});

test("a socket stays up during blocked cleanup, but new messages get dropped without starting an agent", async () => {
  const blockedRemoval = Promise.withResolvers<void>();
  const world = await startSession({ blockedRemoval: blockedRemoval.promise });
  const sender = await receivePeerReceipt(world.root);
  try {
    world.stdin.end();
    await world.retiring;
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "m8", "closing"), ""]);
    expect(await sender.receipt).toMatchObject({
      status: "dropped",
      ...wireObject([["status_detail", "session closed"]]),
    });
    expect(await Bun.file(world.keyPath).exists()).toBe(true);
    expect(world.agy.calls).toEqual([]);
  } finally {
    sender.close();
    blockedRemoval.resolve();
    await world.running;
  }
  expect(await Bun.file(world.keyPath).exists()).toBe(false);
});

test("a failed transcript append drops the peer message before submitting it to agy", async () => {
  const world = await startSession({ isTranscriptBroken: true });
  const sender = await receivePeerReceipt(world.root);
  try {
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "m9", "not durable"), ""]);
    expect(await sender.receipt).toMatchObject({
      status: "dropped",
      ...wireObject([["status_detail", "delivery failed"]]),
    });
    expect(world.agy.calls.some((call) => call.method === "session/prompt")).toBe(false);
  } finally {
    sender.close();
    world.stdin.end();
    await world.running;
  }
});

test("a replay blocked past its deadline never submits a peer prompt", async () => {
  const world = await startSession({ timeoutMs: TIMEOUT_MS, blockedPeerReplayMs: BLOCKED_MS });
  const sender = await receivePeerReceipt(world.root);
  try {
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "m10", "blocked"), ""]);
    expect(await sender.receipt).toMatchObject({
      status: "dropped",
      ...wireObject([["status_detail", "session did not accept message in time"]]),
    });
    expect(world.agy.calls.some((call) => call.method === "session/prompt")).toBe(false);
  } finally {
    sender.close();
    world.stdin.end();
    await world.running;
  }
});

test("an input failure cleans up both the key and the Unix socket", async () => {
  const failedInput = Promise.withResolvers<void>();
  const world = await startSession({ failedInput: failedInput.promise });
  failedInput.reject(new Error("input failed"));
  await expect(world.running).rejects.toThrow("input failed");
  expect(await Bun.file(world.keyPath).exists()).toBe(false);
  expect(peerPathExists(world.socketPath)).toBe(false);
});

test("a busy transcript queues a peer entry that Desktop can cancel before it reaches agy", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const world = await startSession({ firstPrompt: firstPrompt.promise });
  const sender = await receivePeerReceipt(world.root);
  try {
    world.stdin.push({ type: "user", uuid: "local", message: { role: "user", content: "hold" } });
    await waitUntil(() => world.agy.calls.some((call) => call.method === "session/prompt"));
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "cancel-me", "unwanted"), ""]);
    await waitUntil(() => world.harness.transcriptLines.some((line) => line.includes("cancel-me")));
    const queued = world.harness.transcriptLines
      .map((line): unknown => JSON.parse(line))
      .find((row) => isJsonRecord(row) && row.type === "queue-operation" && row.operation === "enqueue");
    if (!isJsonRecord(queued) || typeof queued.commandUuid !== "string") {
      throw new Error("peer queue entry has no cancel id");
    }
    world.stdin.push(
      controlLine(
        "cancel",
        wireObject([
          ["subtype", "cancel_async_message"],
          ["message_uuid", queued.commandUuid],
        ]),
      ),
    );
    await waitUntil(() => findControlReply(world.harness.emitted, "cancel") !== undefined);
    expect(await sender.receipt).toMatchObject(
      wireObject([
        ["status", "dropped"],
        ["orig_msg_id", "cancel-me"],
        ["status_detail", "message cancelled"],
      ]),
    );
  } finally {
    sender.close();
    firstPrompt.resolve(TURN_END);
    world.stdin.end();
    await world.running;
  }
  expect(world.agy.calls.filter((call) => call.method === "session/prompt")).toHaveLength(1);
});

test("an idle step on a running turn can steer an authenticated peer message without a second replay", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const world = await startSession({ firstPrompt: firstPrompt.promise, canSteer: true });
  const sender = await receivePeerReceipt(world.root);
  try {
    world.stdin.push({ type: "user", uuid: "local", message: { role: "user", content: "hold" } });
    await waitUntil(() => world.agy.calls.some((call) => call.method === "session/prompt"));
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "steered", "follow-up"), ""]);
    expect(await sender.receipt).toMatchObject(
      wireObject([
        ["status", "delivered"],
        ["orig_msg_id", "steered"],
      ]),
    );
    expect(world.agy.calls.filter((call) => call.method === "session/prompt")).toHaveLength(2);
    expect(world.harness.emitted.filter((line) => line.type === "user")).toHaveLength(2);
  } finally {
    sender.close();
    firstPrompt.resolve(TURN_END);
    world.stdin.end();
    await world.running;
  }
});
