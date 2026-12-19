import { afterAll, expect, test } from "bun:test";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { peerMessage, receivePeerReceipt, sendPeerLines } from "./_acp-peer-scene.ts";
import { type SceneOptions, startPeerSession, TURN_END } from "./_acp-peer-session-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";
import { isJsonRecord, wireObject } from "./acp-json.policy.ts";
import { peerEnvelope } from "./acp-peer-wire.policy.ts";

const WORKING_LEAD_PREFIX = /^Another Claude session sent a message while you were working:\n</u;
const NAMED_IDLE_ENVELOPE =
  /^Another Claude session sent a message:\n<cross-session-message\b.*from-name="coordinator">\ncheck status\n<\/cross-session-message>$/u;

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

test("an input failure cleans up both the key and the Unix socket", async () => {
  const failedInput = Promise.withResolvers<void>();
  const world = await startSession({ failedInput: failedInput.promise });
  failedInput.reject(new Error("input failed"));
  // Not through `.rejects`, which can hang the run silently (oven-sh/bun#45365); remove when Bun > 1.4.5.
  const failure = await world.running.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(Error);
  expect(failure).toMatchObject({ message: expect.stringContaining("input failed") });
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

test("an idle step on a running turn can steer an authenticated peer message, shown once agy has it, without a second replay", async () => {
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
    // `agy` answers the prompt the message was steered into, and finishes the turn it was given in, its word that it
    // read it: it is shown then, once.
    firstPrompt.resolve(TURN_END);
    await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"));
    expect(world.harness.emitted.filter((line) => line.type === "user")).toHaveLength(2);
    const steeredReplay = world.harness.emitted.find((line) => line.type === "user" && line.isMeta === true);
    expect(steeredReplay).toMatchObject({
      isReplay: true,
      isMeta: true,
      origin: wireObject([
        ["kind", "peer"],
        ["msg_id", "steered"],
        ["body", "follow-up"],
      ]),
      message: { content: expect.stringMatching(WORKING_LEAD_PREFIX) },
    });
  } finally {
    sender.close();
    firstPrompt.resolve(TURN_END);
    world.stdin.end();
    await world.running;
  }
});

test("replays and persists peer sender name, body, isMeta, and idle lead-in on cc-socks delivery", async () => {
  const world = await startSession();
  const sender = await receivePeerReceipt(world.root);
  const content = peerEnvelope({ kind: "message", name: "coordinator", text: "check status" });
  try {
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "named", content), ""]);
    expect(await sender.receipt).toMatchObject({
      status: "delivered",
      ...wireObject([["orig_msg_id", "named"]]),
    });
    const expected = {
      type: "user",
      isMeta: true,
      origin: wireObject([
        ["kind", "peer"],
        ["msg_id", "named"],
        ["name", "coordinator"],
        ["body", "check status"],
      ]),
      message: { role: "user", content: expect.stringMatching(NAMED_IDLE_ENVELOPE) },
    };
    expect(world.harness.emitted.find((line) => line.type === "user")).toMatchObject({
      ...expected,
      isReplay: true,
    });
    const persisted = world.harness.transcriptLines
      .map((line): unknown => JSON.parse(line))
      .find((row) => isJsonRecord(row) && row.type === "user");
    expect(persisted).toMatchObject(expected);
  } finally {
    sender.close();
    world.stdin.end();
    await world.running;
  }
});
