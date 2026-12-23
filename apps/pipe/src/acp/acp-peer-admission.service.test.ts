import { expect, test } from "bun:test";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type LineStream,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps, JsonRecord } from "./acp.types.ts";
import type {
  PeerDelivery,
  PeerEnv,
  PeerInboxOptions,
  PeerOutcome,
  PeerWireMessage,
} from "./acp-peer.types.ts";
import { createPeerDeliveries } from "./acp-peer-inbox.service.ts";
import { runAcpSession } from "./acp-session.service.ts";

const NOTE: PeerWireMessage = { kind: "message", text: "review ready" };

function agent(): FakeAgy {
  return createFakeAgy((method) => {
    if (method === "open" || method === "reopen") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
}

async function startPeer(): Promise<{
  readonly original: FakeAgy;
  readonly revived: FakeAgy;
  readonly emitted: readonly JsonRecord[];
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  send(): Promise<PeerOutcome>;
}> {
  const original = agent();
  const revived = agent();
  const agents = [original, revived];
  const { deps, emitted } = createSessionHarness({ argv: [], agy: original });
  const inbox = Promise.withResolvers<PeerInboxOptions>();
  const deliveries = createPeerDeliveries();
  const stdin = createLineStream();
  const edges: AcpSessionDeps = {
    ...deps,
    startAgy: () => ({ connection: agents.shift()?.connection, reason: "" }),
    openPeerInbox: (_env: PeerEnv, options: PeerInboxOptions) => {
      inbox.resolve(options);
      return Promise.resolve(undefined);
    },
  };
  const running = runAcpSession(edges, stdin.iterable);
  const { enqueue } = await inbox.promise;
  const send = (): Promise<PeerOutcome> =>
    deliveries.accept(NOTE, (delivery: PeerDelivery): void => enqueue(NOTE, delivery));
  stdin.push(controlLine("init", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(emitted, "init") !== undefined);
  return { original, revived, emitted, stdin, running, send };
}

test("a dropped peer leaves a recovery mode free to run during a self-turn", async () => {
  const world = await startPeer();
  try {
    world.stdin.push(controlLine("unset", { subtype: "set_permission_mode", mode: "" }));
    await waitUntil(() => findControlReply(world.emitted, "unset") !== undefined);
    world.original.emit(
      updateOf({
        sessionUpdate: "tool_call",
        toolCallId: "self-tool",
        title: "check",
        kind: "execute",
      }),
    );
    await waitUntil(() => JSON.stringify(world.emitted).includes("self-tool"));
    expect(await world.send()).toMatchObject({ status: "dropped" });
    world.stdin.push(controlLine("restore", { subtype: "set_permission_mode", mode: "default" }));
    await waitUntil(() => findControlReply(world.emitted, "restore") !== undefined);
    expect(findControlReply(world.emitted, "restore")).toMatchObject({ response: { subtype: "success" } });
    expect(world.original.calls.some((call) => call.method === "prompt")).toBe(false);
  } finally {
    world.stdin.push(controlLine("stop", { subtype: "interrupt" }));
    world.stdin.end();
    await world.running;
  }
});

test("a peer message sent as agy ends goes to the agy opened in its place", async () => {
  const world = await startPeer();
  try {
    world.original.closeIncoming();
    expect(await world.send()).toMatchObject({ status: "delivered" });
    expect(world.original.calls.some((call) => call.method === "prompt")).toBe(false);
    const prompt = world.revived.calls.find((call) => call.method === "prompt");
    expect(JSON.stringify(prompt?.params.prompt)).toContain(NOTE.text);
  } finally {
    world.stdin.end();
    await world.running;
  }
});
