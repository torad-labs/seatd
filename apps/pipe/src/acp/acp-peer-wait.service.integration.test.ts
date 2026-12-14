import { afterAll, expect, test } from "bun:test";
import { controlLine, findControlReply, ROSTER_RESULT } from "./_acp-fake.ts";
import { peerMessage, receivePeerReceipt, sendPeerLines } from "./_acp-peer-scene.ts";
import { type SceneOptions, startPeerSession, TURN_END } from "./_acp-peer-session-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * A peer message waits for the session the way a line Desktop typed does: through `agy` starting and through a
 * permission card left open, then it reaches `agy` once, in the order it was sent, and only then is its sender told
 * `delivered`. Each wait is held past the 5 s after which the pipe once dropped such a message.
 */

const LONG_WAIT_MS = 5200;
const LONG_TEST_MS = 30_000;
/** More messages than the receipts the pipe writes at once (128): a burst that waits must still be answered. */
const BURST = 130;

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => Bun.$`rm -rf ${root}`.quiet()));
});

type World = Awaited<ReturnType<typeof startPeerSession>>;

function startSession(options: SceneOptions = {}): Promise<World> {
  return startPeerSession(process.pid, {
    ...options,
    trackRoot: (root: string): void => {
      roots.push(root);
    },
  });
}

function promptTexts(world: World): readonly string[] {
  return world.agy.calls
    .filter((call) => call.method === "session/prompt")
    .map((call) => JSON.stringify(call.params.prompt));
}

/** `agy` asks before running a tool, and Desktop shows the card; resolves to the card's control request. */
async function openPermissionCard(world: World): Promise<JsonRecord | undefined> {
  world.agy.emit({
    jsonrpc: "2.0",
    id: 55,
    method: "session/request_permission",
    params: {
      sessionId: "agy-sess-1",
      toolCall: { toolCallId: "perm-1", title: "rm -rf build", kind: "execute" },
      options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
    },
  });
  await waitUntil(() => world.harness.emitted.some((line) => line.type === "control_request"), "the card");
  return world.harness.emitted.find((line) => line.type === "control_request");
}

function allow(world: World, card: JsonRecord | undefined): void {
  world.stdin.push({
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", card?.request_id ?? ""],
      ["response", { behavior: "allow" }],
    ]),
  });
}

test(
  "a peer message sent while agy is still starting waits for it, then starts a turn and is reported delivered",
  async () => {
    const open = Promise.withResolvers<AcpAnswer>();
    const world = await startSession({ open: open.promise });
    const sender = await receivePeerReceipt(world.root);
    try {
      await sendPeerLines(world.socketPath, [
        world.auth,
        peerMessage(world.root, "m7", "while starting"),
        "",
      ]);
      await waitUntil(() => world.agy.calls.some((call) => call.method === "session/new"));
      await Bun.sleep(LONG_WAIT_MS);
      expect(sender.received).toEqual([]);

      open.resolve({ kind: "result", result: ROSTER_RESULT });

      expect(await sender.receipt).toMatchObject(
        wireObject([
          ["status", "delivered"],
          ["orig_msg_id", "m7"],
        ]),
      );
      const prompts = promptTexts(world);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("while starting");
    } finally {
      sender.close();
      open.resolve({ kind: "result", result: ROSTER_RESULT });
      world.stdin.end();
      await world.running;
    }
    expect(sender.received).toHaveLength(1);
  },
  LONG_TEST_MS,
);

test(
  "peer messages sent while a permission card is open wait for it to close, then reach agy once each, in order",
  async () => {
    const firstPrompt = Promise.withResolvers<AcpAnswer>();
    const world = await startSession({ firstPrompt: firstPrompt.promise, canSteer: true });
    const sender = await receivePeerReceipt(world.root);
    try {
      world.stdin.push({
        type: "user",
        uuid: "turn-1",
        message: { role: "user", content: "clean the build" },
      });
      await waitUntil(() => promptTexts(world).length === 1);
      const card = await openPermissionCard(world);
      await sendPeerLines(world.socketPath, [
        world.auth,
        peerMessage(world.root, "card-1", "first note"),
        "",
      ]);
      await sendPeerLines(world.socketPath, [
        world.auth,
        peerMessage(world.root, "card-2", "second note"),
        "",
      ]);
      await Bun.sleep(LONG_WAIT_MS);
      expect(promptTexts(world)).toEqual([expect.stringContaining("clean the build")]);
      expect(sender.received).toEqual([]);

      allow(world, card);

      await waitUntil(() => sender.received.length === 2, "both receipts");
      expect(sender.received.map((receipt) => [receipt.orig_msg_id, receipt.status])).toEqual([
        ["card-1", "delivered"],
        ["card-2", "delivered"],
      ]);
      expect(promptTexts(world)).toEqual([
        expect.stringContaining("clean the build"),
        expect.stringContaining("first note"),
        expect.stringContaining("second note"),
      ]);
    } finally {
      sender.close();
      firstPrompt.resolve(TURN_END);
      world.stdin.end();
      await world.running;
    }
  },
  LONG_TEST_MS,
);

test(
  "a burst of peer messages larger than the receipt bound waits for agy to start, and each sender is told delivered",
  async () => {
    const open = Promise.withResolvers<AcpAnswer>();
    const world = await startSession({ open: open.promise });
    const sender = await receivePeerReceipt(world.root);
    try {
      const ids = Array.from({ length: BURST }, (_unused, index) => `burst-${index}`);
      await sendPeerLines(world.socketPath, [
        world.auth,
        ...ids.map((id) => peerMessage(world.root, id, `note ${id}`)),
        "",
      ]);
      await waitUntil(() => world.agy.calls.some((call) => call.method === "session/new"));

      open.resolve({ kind: "result", result: ROSTER_RESULT });

      await waitUntil(() => promptTexts(world).length === BURST, "every message reach agy");
      await waitUntil(() => sender.received.length === BURST, "every receipt");
      expect(new Set(sender.received.map((receipt) => receipt.orig_msg_id))).toEqual(new Set(ids));
      expect(sender.received.every((receipt) => receipt.status === "delivered")).toBe(true);
    } finally {
      sender.close();
      open.resolve({ kind: "result", result: ROSTER_RESULT });
      world.stdin.end();
      await world.running;
    }
  },
  LONG_TEST_MS,
);

test("a peer waits for a pending mode and gets a drop receipt on refusal, even mid-turn", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const mode = Promise.withResolvers<AcpAnswer>();
  const world = await startSession({
    firstPrompt: firstPrompt.promise,
    canSteer: true,
    planMode: mode.promise,
  });
  const sender = await receivePeerReceipt(world.root);
  try {
    world.stdin.push({ type: "user", uuid: "initial", message: { role: "user", content: "Work" } });
    await waitUntil(() => promptTexts(world).length === 1);
    world.stdin.push(controlLine("plan", { subtype: "set_permission_mode", mode: "plan" }));
    await waitUntil(() => world.agy.calls.some((call) => call.params.modeId === "plan"));
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "pending", "note one"), ""]);
    await waitUntil(() => world.harness.transcriptLines.some((line) => line.includes("note one")));
    const beforeAnswer = promptTexts(world);
    mode.resolve({ kind: "refused", code: -32_602, message: "unavailable" });
    await waitUntil(() => findControlReply(world.harness.emitted, "plan") !== undefined);
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "refused", "note two"), ""]);
    await waitUntil(() => sender.received.length === 2, "two peer receipts without ending the turn");
    expect(beforeAnswer).toHaveLength(1);
    expect(promptTexts(world)).toHaveLength(1);
    expect(sender.received.map((receipt) => receipt.status)).toEqual(["dropped", "dropped"]);
  } finally {
    mode.resolve(TURN_END);
    firstPrompt.resolve(TURN_END);
    sender.close();
    world.stdin.end();
    await world.running;
  }
});

test("a peer submitted from idle after mode refusal is dropped, then a valid mode permits delivery", async () => {
  const mode = Promise.withResolvers<AcpAnswer>();
  const world = await startSession({ planMode: mode.promise });
  const sender = await receivePeerReceipt(world.root);
  try {
    world.stdin.push(controlLine("init", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(world.harness.emitted, "init") !== undefined);
    world.stdin.push(controlLine("plan", { subtype: "set_permission_mode", mode: "plan" }));
    mode.resolve({ kind: "refused", code: -32_602, message: "unavailable" });
    await waitUntil(() => findControlReply(world.harness.emitted, "plan") !== undefined);
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "one", "blocked"), ""]);
    expect(await sender.receipt).toMatchObject({ status: "dropped" });
    world.stdin.push(controlLine("restore", { subtype: "set_permission_mode", mode: "default" }));
    await waitUntil(() => findControlReply(world.harness.emitted, "restore") !== undefined);
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "two", "delivered"), ""]);
    await waitUntil(() => sender.received.length === 2);
    expect(sender.received[1]?.status).toBe("delivered");
    expect(promptTexts(world)).toEqual([expect.stringContaining("delivered")]);
    expect(world.harness.emitted.some((line) => JSON.stringify(line).includes("blocked"))).toBe(false);
  } finally {
    sender.close();
    world.stdin.end();
    await world.running;
  }
});

test("a pending mode never holds an approval response or interrupt behind it", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const mode = Promise.withResolvers<AcpAnswer>();
  const world = await startSession({ firstPrompt: firstPrompt.promise, planMode: mode.promise });
  try {
    world.stdin.push({ type: "user", uuid: "initial", message: { role: "user", content: "Work" } });
    await waitUntil(() => promptTexts(world).length === 1);
    const card = await openPermissionCard(world);
    const { emitted } = world.harness;
    const offset = emitted.length;
    world.stdin.push(controlLine("plan", { subtype: "set_permission_mode", mode: "plan" }));
    await waitUntil(() => world.agy.calls.some((call) => call.params.modeId === "plan"));
    allow(world, card);
    await waitUntil(() => emitted.slice(offset).some((line) => line.state === "running"));
    world.stdin.push(controlLine("stop", { subtype: "interrupt" }));
    await waitUntil(() => findControlReply(emitted, "stop") !== undefined);
    expect(findControlReply(emitted, "plan")).toBeUndefined();
    expect(findControlReply(emitted, "stop")).toMatchObject({ response: { subtype: "success" } });
    expect(world.agy.calls.some((call) => call.method === "session/cancel")).toBe(true);
  } finally {
    mode.resolve(TURN_END);
    firstPrompt.resolve(TURN_END);
    world.stdin.end();
    await world.running;
  }
});
