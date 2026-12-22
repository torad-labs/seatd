import { afterAll, expect, test } from "bun:test";
import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import {
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  parsedRecord,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import { endOwned, ownFolder } from "./_acp-owned-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import { appendTo, drivenWatchOf } from "./_acp-wakeup-watch-scene.ts";
import type {
  AcpAnswer,
  JsonRecord,
  JsonValue,
  WakeupTranscriptStep,
  WakeupWatcher,
  WakeupWatchPort,
} from "./acp.types.ts";
import { arrayField, isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { createWakeupWatchPort } from "./acp-wakeup-watch.adapter.ts";

/*
 * When `agy` reads a long (>4 KiB) prompt, such as the first message sent after a cross-model handoff, it appends a
 * truncated `USER_INPUT` step to `transcript.jsonl` right before flushing the whole step to `transcript_full.jsonl`.
 * Even when the directory watch wakes on `transcript.jsonl` before `transcript_full.jsonl` finishes flushing, the
 * bridge resolves the whole prompt body and records `inbox_entered` while `agy` still holds `session/prompt` open.
 */

afterAll(endOwned);

const INBOX_UUID = "5eed0000-0000-4000-8000-0000000000c1";
const SESSION_ID = "6eed0000-0000-4000-8000-0000000000c1";
const AGY_SESSION_ID = "agy-sess-1";
const LONG_SENTENCES = 320;
const CUT_CHARS = 4096;
const LONG_POLL_MS = 60_000;
const READ_STEP = 1;
const STOPPED: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const READ_NOTE =
  "<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-22T14:23:01-06:00.\n</ADDITIONAL_METADATA>";

type WatchInput = Parameters<WakeupWatchPort["watch"]>[0];

function userInputLine(options: {
  readonly stepIndex: number;
  readonly content: string;
  readonly isCut?: boolean;
}): string {
  const fields: [string, JsonValue][] = [
    ["type", "USER_INPUT"],
    ["step_index", options.stepIndex],
    ["content", options.content],
  ];
  if (options.isCut === true) {
    fields.push(["truncated_fields", ["content"]]);
  }
  return `${JSON.stringify(wireObject(fields))}\n`;
}

function sentPromptBody(calls: readonly { readonly method: string; readonly params: JsonRecord }[]): string {
  const promptCall = calls.find((call) => call.method === "session/prompt");
  return arrayField(promptCall?.params, "prompt")
    .filter(isJsonRecord)
    .filter((block) => block.type === "text")
    .map((block) => stringField(block, "text") ?? "")
    .join("");
}

function removalsOf(lines: readonly string[]): readonly (string | undefined)[] {
  return lines
    .map((line) => parsedRecord(line))
    .filter(
      (line): line is JsonRecord =>
        line !== undefined &&
        line.type === "queue-operation" &&
        line.operation === "remove" &&
        line.commandUuid === INBOX_UUID,
    )
    .map((line) => stringField(line, "reason"));
}

interface LaggingWatchScene {
  readonly logs: string;
  readonly wakeupWatch: WakeupWatchPort;
  stepsDelivered(): number;
  emitCutBeforeFull(fullContent: string): Promise<void>;
}

async function createLaggingWatchScene(root: string): Promise<LaggingWatchScene> {
  const logs = `${fixtureBrainOf(root)}/${AGY_SESSION_ID}/.system_generated/logs`;
  await Bun.write(
    `${logs}/transcript.jsonl`,
    `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "OK" })}\n`,
  );
  const driven = drivenWatchOf(root);
  let pendingFull = "";
  let tailReads = 0;
  const laggingAgyState = {
    ...driven.agy,
    readFullTranscriptTail: async (
      ...args: Parameters<typeof driven.agy.readFullTranscriptTail>
    ): ReturnType<typeof driven.agy.readFullTranscriptTail> => {
      tailReads += 1;
      const slice = await driven.agy.readFullTranscriptTail(...args);
      if (tailReads === 1 && pendingFull.length > 0) {
        await Bun.write(
          `${logs}/transcript_full.jsonl`,
          userInputLine({ stepIndex: READ_STEP, content: pendingFull }),
        );
      }
      return slice;
    },
  };
  const basePort = createWakeupWatchPort(laggingAgyState, { pollMs: LONG_POLL_MS });
  const counts = { delivered: 0 };
  const wakeupWatch: WakeupWatchPort = {
    watch: (input: WatchInput): WakeupWatcher =>
      basePort.watch({
        ...input,
        onStep: (step: WakeupTranscriptStep): void => {
          input.onStep(step);
          counts.delivered += 1;
        },
      }),
  };
  return {
    logs,
    wakeupWatch,
    stepsDelivered: (): number => counts.delivered,
    emitCutBeforeFull: async (fullContent: string): Promise<void> => {
      pendingFull = fullContent;
      await appendTo(
        `${logs}/transcript.jsonl`,
        userInputLine({ stepIndex: READ_STEP, content: `${fullContent.slice(0, CUT_CHARS)}…`, isCut: true }),
      );
      driven.raise();
    },
  };
}

test("a truncated >4 KiB seatd inbox prompt records inbox_entered while held open even when transcript_full.jsonl flushes after transcript.jsonl wakes the watch", async () => {
  const root = `/tmp/seatd-inbox-cut-${crypto.randomUUID()}`;
  const releaseFolder = ownFolder(root);
  const scene = await createLaggingWatchScene(root);
  const submitted = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return submitted.promise;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({
    argv: [`--session-id=${SESSION_ID}`],
    agy,
    wakeupWatch: scene.wakeupWatch,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  const words = `${"Handoff context line before the message. ".repeat(LONG_SENTENCES)}Ship the fix now.`;

  try {
    stdin.push({
      type: "user",
      uuid: INBOX_UUID,
      seatdInbox: true,
      message: { role: "user", content: words },
    });
    await waitUntil(
      () => agy.calls.some((call) => call.method === "session/prompt"),
      "agy receiving the >4 KiB session/prompt",
    );
    await scene.emitCutBeforeFull(
      `<USER_REQUEST>\n${sentPromptBody(agy.calls)}\n</USER_REQUEST>\n${READ_NOTE}`,
    );
    await waitUntil(() => scene.stepsDelivered() === 1, "the watcher delivering the user_input step");
    const whileHeldOpen = removalsOf(harness.transcriptLines);

    submitted.resolve(STOPPED);
    await waitUntil(() => removalsOf(harness.transcriptLines).length > 0, "the turn's inbox verdict");

    expect(whileHeldOpen).toEqual(["inbox_entered"]);
    expect(removalsOf(harness.transcriptLines)).toEqual(["inbox_entered"]);
  } finally {
    submitted.resolve(STOPPED);
    stdin.end();
    await running;
    releaseFolder();
  }
});
