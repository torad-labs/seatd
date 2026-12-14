import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  type LineStream,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpSessionDeps, JsonRecord } from "./acp.types.ts";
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

function agent(plan?: Promise<AcpAnswer>): FakeAgy {
  return createFakeAgy((method, params) => {
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (params.modeId === "plan" && plan !== undefined) {
      return plan;
    }
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
}

async function startPeer(plan: Promise<AcpAnswer>): Promise<{
  readonly original: FakeAgy;
  readonly revived: FakeAgy;
  readonly emitted: readonly JsonRecord[];
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  send(): Promise<PeerOutcome>;
}> {
  const original = agent(plan);
  const revived = agent();
  const agents = [original, revived];
  const { deps, emitted } = createSessionHarness({ argv: [], agy: original });
  const inbox = Promise.withResolvers<PeerInboxOptions>();
  const deliveries = createPeerDeliveries();
  const stdin = createLineStream();
  const edges: AcpSessionDeps = {
    ...deps,
    startAgy: () => Promise.resolve({ connection: agents.shift()?.connection, reason: "" }),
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
  stdin.push(controlLine("plan", { subtype: "set_permission_mode", mode: "plan" }));
  await waitUntil(() => original.calls.some((call) => call.params.modeId === "plan"));
  return { original, revived, emitted, stdin, running, send };
}

test("a dropped peer leaves a recovery mode free to run during a self-turn", async () => {
  const world = await startPeer(Promise.resolve({ kind: "refused", code: -32_602, message: "unavailable" }));
  try {
    await waitUntil(() => findControlReply(world.emitted, "plan") !== undefined);
    world.original.emit(
      updateEnvelope({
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
    expect(world.original.calls.some((call) => call.method === "session/prompt")).toBe(false);
  } finally {
    world.stdin.push(controlLine("stop", { subtype: "interrupt" }));
    world.stdin.end();
    await world.running;
  }
});

test("a peer admitted after a mode revives agy goes to the replacement connection", async () => {
  const mode = Promise.withResolvers<AcpAnswer>();
  const world = await startPeer(mode.promise);
  try {
    const receipt = world.send();
    world.stdin.push(controlLine("ping", { subtype: "get_binary_version" }));
    await waitUntil(() => findControlReply(world.emitted, "ping") !== undefined);
    mode.resolve({ kind: "ended" });
    expect(await receipt).toMatchObject({ status: "delivered" });
    expect(world.original.calls.some((call) => call.method === "session/prompt")).toBe(false);
    const prompt = world.revived.calls.find((call) => call.method === "session/prompt");
    expect(JSON.stringify(prompt?.params.prompt)).toContain(NOTE.text);
  } finally {
    mode.resolve({ kind: "ended" });
    world.stdin.end();
    await world.running;
  }
});
