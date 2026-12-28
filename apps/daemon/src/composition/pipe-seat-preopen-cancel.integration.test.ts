import { expect, test } from "bun:test";
import { listenerOf, message } from "#features/messaging/_turn-queue-world.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  parsedRecord,
} from "../../../pipe/src/acp/_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT } from "../../../pipe/src/acp/_acp-fake-connection.ts";
import { promptCalls } from "../../../pipe/src/acp/_acp-steer-scene.ts";
import { waitUntil } from "../../../pipe/src/acp/_acp-wait.ts";
import type { AgentAnswer, JsonRecord, TranscriptStore } from "../../../pipe/src/acp/acp.types.ts";
import { recordField, stringField } from "../../../pipe/src/acp/acp-json.policy.ts";
import { runAgyDesktop } from "../../../pipe/src/stream/pipe-agy-desktop.service.ts";
import {
  launcherAsks,
  launcherWrote,
  pipeInboxOf,
  type Rig,
  sessionWrites,
  TICK_MS,
  withRig,
} from "./_pipe-inbox-rig.ts";

const TARGET = { childId: "opening-bridge", cancelScope: "opening-inbox" };
const MESSAGE_ID = "preopen-message";
const WORDS = "Run the report";
const PAST_SETTLE_MS = 2500;
const INIT = "desktop-init";
const TOOL_USE_ID = "tool_use_id";

function recordOf(line: string): JsonRecord {
  const record = parsedRecord(line);
  if (record === undefined) {
    throw new Error("the relay line is not a JSON record");
  }
  return record;
}

interface OpeningBridge {
  readonly agy: ReturnType<typeof createFakeAgy>;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly opening: PromiseWithResolvers<AgentAnswer>;
  readonly allowAppend: PromiseWithResolvers<void>;
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly running: Promise<void>;
}

interface Withdrawal {
  readonly rig: Rig;
  readonly bridge: OpeningBridge;
  readonly inbox: ReturnType<typeof pipeInboxOf>;
  readonly caller: ReturnType<typeof listenerOf>;
  readonly actor: ReturnType<typeof listenerOf>;
  readonly original: JsonRecord;
  readonly response: JsonRecord | undefined;
  readonly replyBeforeAppend: JsonRecord | undefined;
  readonly transcript: readonly JsonRecord[];
  readonly next: ReturnType<typeof launcherAsks>;
}

function openBridge(rig: Rig, isInitializedFirst: boolean): OpeningBridge {
  const allowAppend = Promise.withResolvers<void>();
  const opening = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "open") {
      return opening.promise;
    }
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
  const stdin = createLineStream();
  const harness = createSessionHarness({ argv: [`--session-id=${rig.sessionId}`], agy });
  const deps = {
    ...harness.deps,
    openTranscript: (sessionId: string): TranscriptStore => {
      if (sessionId !== rig.sessionId) {
        throw new Error("the bridge chose a different transcript from the daemon");
      }
      return {
        readExisting: (): Promise<undefined> => Promise.resolve(undefined),
        appendLine: async (line: string): Promise<void> => {
          await allowAppend.promise;
          sessionWrites(rig, recordOf(line));
        },
      };
    },
  };
  const running = runAgyDesktop(deps, stdin.iterable);
  if (isInitializedFirst) {
    stdin.push(controlLine(INIT, { subtype: "initialize" }));
  }
  return { agy, stdin, opening, allowAppend, harness, running };
}

async function withPendingWithdrawal(
  intent: "cancel" | "now",
  check: (world: Withdrawal) => Promise<void>,
): Promise<void> {
  await withRig(async (rig) => {
    const world = await withdrawBeforeOpen(rig, intent);
    try {
      await check(world);
    } finally {
      world.bridge.opening.resolve({ kind: "result", result: ROSTER_RESULT });
      world.bridge.stdin.end();
      await world.bridge.running;
    }
  });
}

async function withdrawBeforeOpen(rig: Rig, intent: "cancel" | "now"): Promise<Withdrawal> {
  const isInitializedFirst = intent === "now";
  const bridge = openBridge(rig, isInitializedFirst);
  const inbox = pipeInboxOf(rig, () => crypto.randomUUID());
  const caller = listenerOf();
  const actor = listenerOf();
  rig.again.next.clock.advance(TICK_MS);
  const first = launcherAsks(rig, TARGET);
  if (isInitializedFirst) {
    await waitUntil(() => bridge.agy.calls.some((call) => call.method === "open"));
  }
  inbox.queue.receive(message(MESSAGE_ID, WORDS, "app"), caller);
  const written = await launcherWrote(rig, first, TARGET);
  const original = recordOf(written.line);
  bridge.stdin.push(original);
  await waitUntil(() => bridge.agy.calls.some((call) => call.method === "open"));
  await inbox.settle();
  inbox.queue.receive({ kind: intent, id: MESSAGE_ID }, actor);
  const cancel = await launcherWrote(rig, written.next, TARGET);
  const cancelLine = recordOf(cancel.line);
  const requestId = stringField(cancelLine, "request_id") ?? "";
  bridge.stdin.push(cancelLine);
  await inbox.settle();
  const barrier = "before-transcript-append";
  bridge.stdin.push(controlLine(barrier, { subtype: "get_binary_version" }));
  await waitUntil(() => findControlReply(bridge.harness.emitted, barrier) !== undefined);
  const replyBeforeAppend = findControlReply(bridge.harness.emitted, requestId);
  // A written cancellation is not a withdrawal, even after the native settle deadline.
  rig.again.next.clock.advance(PAST_SETTLE_MS - TICK_MS);
  await inbox.tick();
  bridge.allowAppend.resolve();
  await waitUntil(() => findControlReply(bridge.harness.emitted, requestId) !== undefined);
  const response = recordField(
    recordField(findControlReply(bridge.harness.emitted, requestId), "response"),
    "response",
  );
  const transcript = (await Bun.file(rig.livePath).text()).trim().split("\n").map(recordOf);
  return {
    rig,
    bridge,
    inbox,
    caller,
    actor,
    original,
    response,
    replyBeforeAppend,
    transcript,
    next: cancel.next,
  };
}

test("a sender can cancel a prompt that is waiting for its own native open", async () => {
  await withPendingWithdrawal(
    "cancel",
    async ({ bridge, inbox, caller, actor, original, response, replyBeforeAppend, transcript }) => {
      expect(replyBeforeAppend).toBeUndefined();
      expect(response?.cancelled).toBe(true);
      expect(transcript).toContainEqual(
        expect.objectContaining({
          operation: "remove",
          commandUuid: original.uuid,
          reason: "cleared_on_cancel",
        }),
      );
      await inbox.tick();
      bridge.opening.resolve({ kind: "result", result: ROSTER_RESULT });
      bridge.stdin.end();
      await bridge.running;

      expect(actor.heard).toEqual([{ cancel: MESSAGE_ID, receipt: "done" }]);
      expect(caller.heard.at(-1)).toMatchObject({ receipt: "cancelled", left: "dropped" });
      expect(promptCalls(bridge.agy)).toEqual([]);
    },
  );
});

test("Send now waits for late withdrawal behind initialize and submits only the priority resend", async () => {
  await withPendingWithdrawal(
    "now",
    async ({
      rig,
      bridge,
      inbox,
      caller,
      actor,
      original,
      response,
      replyBeforeAppend,
      transcript,
      next,
    }) => {
      expect(replyBeforeAppend).toBeUndefined();
      expect(response?.cancelled).toBe(true);
      expect(transcript).toContainEqual(
        expect.objectContaining({
          operation: "remove",
          commandUuid: original.uuid,
          reason: "cleared_on_cancel",
        }),
      );
      sessionWrites(rig, {
        type: "user",
        message: { content: [{ type: "tool_result", [TOOL_USE_ID]: "t-1" }] },
      });
      const ticking = inbox.tick();
      const resend = await launcherWrote(rig, next, TARGET);
      const line = recordOf(resend.line);
      bridge.stdin.push(line);
      bridge.opening.resolve({ kind: "result", result: ROSTER_RESULT });
      await ticking;
      bridge.stdin.end();
      await bridge.running;
      await inbox.tick();

      expect(line).toMatchObject({ priority: "now", uuid: expect.any(String) });
      expect(line.uuid).not.toBe(original.uuid);
      expect(promptCalls(bridge.agy)).toHaveLength(1);
      expect(JSON.stringify(promptCalls(bridge.agy)[0]?.prompt)).toContain(WORDS);
      expect(actor.heard).toEqual([{ now: MESSAGE_ID, receipt: "done" }]);
      expect(caller.receiptsOf(MESSAGE_ID)).toContain("entered");
    },
  );
});
