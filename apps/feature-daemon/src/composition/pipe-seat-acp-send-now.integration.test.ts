import { expect, test } from "bun:test";
import { listenerOf, message } from "#features/messaging/_turn-queue-world.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  parsedRecord,
  ROSTER_RESULT,
  updateEnvelope,
} from "../../../pipe/src/acp/_acp-fake.ts";
import { createFakeWakeupWatch } from "../../../pipe/src/acp/_acp-fake-stores.ts";
import { promptCalls, readStepOf } from "../../../pipe/src/acp/_acp-steer-scene.ts";
import { waitUntil } from "../../../pipe/src/acp/_acp-wait.ts";
import type { AcpAnswer, JsonRecord, TranscriptStore } from "../../../pipe/src/acp/acp.types.ts";
import { stringField, wireObject } from "../../../pipe/src/acp/acp-json.policy.ts";
import { runAcpSession } from "../../../pipe/src/acp/acp-session.service.ts";
import { launcherAsks, pipeInboxOf, type Rig, sessionWrites, TICK_MS, withRig } from "./_pipe-inbox-rig.ts";

/*
 * End-to-end tests wiring the real `seatd-pipe --acp` bridge (`runAcpSession`) to the real daemon pipe turn inbox
 * (`createPipeQueue` + `createPipeSessionBridge` + `default-profiles.json`): pressing Send now or Cancel on a queued
 * message always works while `agy` runs a foreground tool, thinks with no open tools, or awaits a permission dialog.
 */

const TARGET = { childId: "acp-send-now", cancelScope: "acp-send-now-scope" };
const END: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const TURN_REPLY = "Working on turn 1.";
const PERMISSION_REQUEST_ID = 99;
const SECOND = 2;
const THIRD = 3;

function recordOf(line: string): JsonRecord {
  const record = parsedRecord(line);
  if (record === undefined) {
    throw new Error("relay line is not a JSON record");
  }
  return record;
}

async function openSleepTool(scene: LiveBridgeScene): Promise<void> {
  scene.agy.emit(
    updateEnvelope({ sessionUpdate: "tool_call", toolCallId: "cmd-1", title: "sleep 12", kind: "execute" }),
  );
  await waitUntil(() => JSON.stringify(scene.harness.emitted).includes("cmd-1"));
}

interface LiveBridgeScene {
  readonly rig: Rig;
  readonly inbox: ReturnType<typeof pipeInboxOf>;
  readonly agy: FakeAgy;
  readonly wakeup: ReturnType<typeof createFakeWakeupWatch>;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly firstPrompt: PromiseWithResolvers<AcpAnswer>;
  readonly running: Promise<void>;
  stopRelay(): void;
}

function createBusyAgy(firstPrompt: PromiseWithResolvers<AcpAnswer>): FakeAgy {
  let prompts = 0;
  return createFakeAgy((method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "session/prompt") {
      return { kind: "result", result: {} };
    }
    prompts += 1;
    if (prompts === 1) {
      self.emit(
        updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: TURN_REPLY } }),
      );
      return firstPrompt.promise;
    }
    return END;
  });
}

function startRelayPump(rig: Rig, stdin: ReturnType<typeof createLineStream>): () => void {
  let isStopped = false;
  const step = async (written?: string): Promise<void> => {
    if (isStopped) {
      return;
    }
    const taken = await launcherAsks(rig, { ...TARGET, ...(written !== undefined && { written }) });
    if (isStopped || !taken.ok || taken.value === undefined) {
      return;
    }
    stdin.push(recordOf(taken.value.line));
    await step(taken.value.id);
  };
  void step().catch((error: unknown) => {
    reportError(error);
  });
  return (): void => {
    isStopped = true;
  };
}

async function startBusyAcpScene(rig: Rig): Promise<LiveBridgeScene> {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createBusyAgy(firstPrompt);
  const wakeup = createFakeWakeupWatch();
  const stdin = createLineStream();
  const harness = createSessionHarness({
    argv: [`--session-id=${rig.sessionId}`],
    agy,
    wakeupWatch: wakeup.port,
  });
  const deps = {
    ...harness.deps,
    canSteerTurns: true,
    openTranscript: (): TranscriptStore => ({
      readExisting: (): Promise<undefined> => Promise.resolve(undefined),
      appendLine: (line: string): Promise<void> => {
        sessionWrites(rig, recordOf(line));
        return Promise.resolve();
      },
    }),
  };
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-turn-1", message: { role: "user", content: "Run the long job" } });
  await waitUntil(() => harness.emitted.some((line) => JSON.stringify(line).includes(TURN_REPLY)));
  wakeup.emit(readStepOf(agy, 1));
  const inbox = pipeInboxOf(rig, () => crypto.randomUUID());
  const stopRelay = startRelayPump(rig, stdin);
  rig.again.next.clock.advance(TICK_MS);
  return { rig, inbox, agy, wakeup, stdin, harness, firstPrompt, running, stopRelay };
}

async function withBusyAcpScene(check: (scene: LiveBridgeScene) => Promise<void>): Promise<void> {
  await withRig(async (rig) => {
    const scene = await startBusyAcpScene(rig);
    try {
      await check(scene);
    } finally {
      scene.stopRelay();
      scene.firstPrompt.resolve(END);
      scene.stdin.end();
      await scene.running;
      scene.inbox.queue.seatEnded("done");
      await scene.inbox.settle();
    }
  });
}

async function holdMessage(
  scene: LiveBridgeScene,
  id: string,
  text: string,
): Promise<ReturnType<typeof listenerOf>> {
  const caller = listenerOf();
  scene.inbox.queue.receive(message(id, text, "app"), caller);
  await scene.inbox.settle();
  await scene.inbox.tick();
  await scene.inbox.tick();
  return caller;
}

async function sendNowAndCancelTurn(
  scene: LiveBridgeScene,
  id: string,
): Promise<ReturnType<typeof listenerOf>> {
  const actor = listenerOf();
  scene.inbox.queue.receive({ kind: "now", id }, actor);
  await scene.inbox.settle();
  await scene.inbox.tick();
  await waitUntil(() => scene.agy.calls.some((call) => call.method === "session/cancel"), "session/cancel");
  scene.firstPrompt.resolve(CANCELLED);
  return actor;
}

for (const mode of ["foreground-tool", "thinking"] as const) {
  test(`mid-turn inbox message steers immediately into agy without queueing (${mode})`, async () => {
    await withBusyAcpScene(async (scene) => {
      if (mode === "foreground-tool") {
        await openSleepTool(scene);
      } else {
        scene.agy.emit(
          updateEnvelope({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Planning..." },
          }),
        );
      }
      const caller = listenerOf();
      scene.inbox.queue.receive(message("m1", "Steer and check prod", "app"), caller);
      await waitUntil(() => promptCalls(scene.agy).length === SECOND, "steered prompt reached agy");
      scene.wakeup.emit(readStepOf(scene.agy, SECOND));
      await scene.inbox.settle();
      await scene.inbox.tick();

      expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "settled"]);
      expect(scene.agy.calls.some((call) => call.method === "session/cancel")).toBe(false);
      expect(promptCalls(scene.agy)).toHaveLength(SECOND);
      expect(JSON.stringify(promptCalls(scene.agy)[1]?.prompt)).toContain("Steer and check prod");
    });
  });
}

function openPermissionDialog(scene: LiveBridgeScene): void {
  scene.agy.emit({
    jsonrpc: "2.0",
    id: PERMISSION_REQUEST_ID,
    method: "session/request_permission",
    params: {
      sessionId: "agy-sess-1",
      toolCall: { toolCallId: "perm-1", title: "rm", kind: "execute" },
      options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
    },
  });
}

test("Send now forces a held message through and drops an open permission dialog", async () => {
  await withBusyAcpScene(async (scene) => {
    openPermissionDialog(scene);
    await waitUntil(() => scene.harness.emitted.some((line) => line.type === "control_request"));
    const caller = await holdMessage(scene, "m1", "Stop and check prod");
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held"]);

    const actor = await sendNowAndCancelTurn(scene, "m1");
    await waitUntil(() => promptCalls(scene.agy).length === SECOND, "priority now prompt reached agy");
    scene.wakeup.emit(readStepOf(scene.agy, SECOND));
    await scene.inbox.tick();

    expect(actor.heard).toEqual([{ now: "m1", receipt: "done" }]);
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered", "settled"]);
    expect(scene.harness.emitted.some((line) => line.type === "control_cancel_request")).toBe(true);
    expect(promptCalls(scene.agy)).toHaveLength(SECOND);
  });
});

test("Send now on the second permission-held message runs it ahead of the first, and each runs once", async () => {
  await withBusyAcpScene(async (scene) => {
    openPermissionDialog(scene);
    await waitUntil(() => scene.harness.emitted.some((line) => line.type === "control_request"));
    const first = await holdMessage(scene, "m1", "First queued");
    const second = await holdMessage(scene, "m2", "Urgent second");
    expect(first.receiptsOf("m1")).toEqual(["accepted", "entering", "held"]);
    expect(second.receiptsOf("m2")).toEqual(["accepted", "entering", "held"]);

    const actor = await sendNowAndCancelTurn(scene, "m2");
    await waitUntil(() => promptCalls(scene.agy).length === THIRD, "both messages ran in order");
    scene.wakeup.emit(readStepOf(scene.agy, SECOND));
    scene.wakeup.emit(readStepOf(scene.agy, THIRD));
    // A single scan must start after both read receipts reach the transcript.
    await scene.inbox.settle();
    await scene.inbox.tick();

    expect(actor.heard).toEqual([{ now: "m2", receipt: "done" }]);
    expect(second.receiptsOf("m2")).toEqual(["accepted", "entering", "held", "entered", "settled"]);
    expect(first.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered", "settled"]);
    expect(JSON.stringify(promptCalls(scene.agy)[1]?.prompt)).toContain("Urgent second");
    expect(JSON.stringify(promptCalls(scene.agy)[2]?.prompt)).toContain("First queued");
  });
});

test("Cancel while a permission dialog holds input withdraws cleanly without interrupting the running turn", async () => {
  await withBusyAcpScene(async (scene) => {
    openPermissionDialog(scene);
    await waitUntil(() => scene.harness.emitted.some((line) => line.type === "control_request"));
    const caller = await holdMessage(scene, "m1", "Never mind");
    const actor = listenerOf();
    scene.inbox.queue.receive({ kind: "cancel", id: "m1" }, actor);
    await scene.inbox.settle();
    await scene.inbox.tick();

    expect(actor.heard).toEqual([{ cancel: "m1", receipt: "done" }]);
    expect(caller.heard.at(-1)).toMatchObject({ id: "m1", receipt: "cancelled", left: "dropped" });
    expect(promptCalls(scene.agy)).toHaveLength(1);
    expect(scene.agy.calls.some((call) => call.method === "session/cancel")).toBe(false);
  });
});

test("without Send now, a permission-held message starts immediately once the permission closes and background work ends at agy's reply", async () => {
  await withBusyAcpScene(async (scene) => {
    openPermissionDialog(scene);
    await waitUntil(() => scene.harness.emitted.some((line) => line.type === "control_request"));
    const caller = await holdMessage(scene, "m1", "Check linux next");
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held"]);

    const req = scene.harness.emitted.find((line) => line.type === "control_request");
    scene.stdin.push({
      type: "control_response",
      response: wireObject([
        ["subtype", "success"],
        ["request_id", stringField(req, "request_id") ?? ""],
        ["response", { behavior: "allow" }],
      ]),
    });
    await waitUntil(() => promptCalls(scene.agy).length === SECOND, "steered after permission answered");
    scene.wakeup.emit(readStepOf(scene.agy, SECOND));
    await scene.inbox.tick();

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered", "settled"]);
    expect(scene.agy.calls.some((call) => call.method === "session/cancel")).toBe(false);
  });
});
