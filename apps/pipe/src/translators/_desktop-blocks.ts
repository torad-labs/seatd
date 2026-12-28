import { type FakeAgy, updateOf } from "../acp/_acp-fake-connection.ts";
import { barrier, END_TURN, readStep, say } from "../acp/_acp-interaction-scene.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { arrayField, isJsonRecord, parseJsonRecordLine, recordField } from "../acp/acp-json.policy.ts";
import { compared } from "./_desktop-comparison.ts";
import type { DesktopRoute } from "./_desktop-routes.ts";
import { ended, message, SECOND, started } from "./_desktop-scenario.ts";

function content(line: JsonRecord): readonly JsonValue[] {
  return arrayField(recordField(line, "message"), "content");
}

/** A progress paragraph followed by two reads in the same assistant message. */
function parallelReads(agy: FakeAgy | undefined): void {
  const calls = ["read-a", "read-b"];
  for (const toolCallId of calls) {
    agy?.emit(
      updateOf({
        sessionUpdate: "tool_call",
        toolCallId,
        title: "Read file",
        kind: "read",
        status: "pending",
      }),
    );
  }
  for (const toolCallId of calls) {
    agy?.emit(updateOf({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" }));
  }
}

function matchesRow(line: JsonRecord, row: JsonRecord | undefined): boolean {
  return (
    row !== undefined &&
    line.uuid === row.uuid &&
    recordField(line, "message")?.id === recordField(row, "message")?.id &&
    JSON.stringify(content(line)) === JSON.stringify(content(row))
  );
}

function isSingleBlock(line: JsonRecord, kind: string | undefined): boolean {
  const blocks = content(line);
  const [block] = blocks;
  return blocks.length === 1 && isJsonRecord(block) && block.type === kind;
}

/** Live rows must reconcile by UUID even when the same words occur in two different messages. */
function blockGaps(route: DesktopRoute, expected: readonly string[]): string[] {
  const saved = route.scene.harness.transcriptLines
    .map((line) => parseJsonRecordLine(line))
    .filter((line): line is JsonRecord => line?.type === "assistant");
  const gaps: string[] = [];
  let at = 0;
  for (const [index, line] of route.shown.entries()) {
    if (line.type === "assistant") {
      const row = saved[at];
      const msg = recordField(line, "message");
      if (!matchesRow(line, row)) {
        gaps.push(`block ${at} differs from its transcript row`);
      }
      if (!isSingleBlock(line, expected[at])) {
        gaps.push(`expected one ${expected[at]} at ${at}`);
      }
      if (
        msg?.stop_reason !== null ||
        recordField(route.shown[index + 1], "event")?.type !== "content_block_stop"
      ) {
        gaps.push(`wrong close order at ${at}`);
      }
      at += 1;
    }
  }
  if (at !== saved.length || at !== expected.length) {
    gaps.push(`got ${at} live for ${saved.length} saved, expected ${expected.length}`);
  }
  return gaps;
}

/** A steer receipt after both answers streamed must not generate another copy of the follow-up. */
async function checkStreamedSteer(): Promise<readonly string[]> {
  const issues: string[] = [];
  const { gaps, fields } = await compared(async (route) => {
    const [agy] = route.scene.agys;
    await started(route, "Give the code");
    route.scene.wakeup.emit(readStep(route.scene, 1));
    await route.say(message(SECOND, "PING"));
    await waitUntil(() => route.scene.prompts.length === 2, "steer sent");
    say(agy, "571\n\nPONG");
    await barrier(agy);
    const step = { kind: "planner", thinking: "", toolCalls: [], usage: undefined } as const;
    route.scene.wakeup.emit({ ...step, content: "571" });
    route.scene.wakeup.emit(readStep(route.scene, 2));
    route.scene.wakeup.emit({ ...step, content: "PONG" });
    route.scene.prompts[1]?.resolve(END_TURN);
    await ended(route);
    issues.push(...blockGaps(route, ["text"]));
  });
  return [...issues, ...gaps, ...fields];
}

async function checkLostCall(): Promise<readonly string[]> {
  const issues: string[] = [];
  const { gaps, fields } = await compared(async (route) => {
    const [agy] = route.scene.agys;
    await started(route, "Check progress");
    say(agy, "Before checkpoint.");
    await barrier(agy);
    route.scene.wakeup.emit({
      kind: "checkpoint",
      stepIndex: 1,
      summary: "So far",
      isTruncated: false,
      preTokens: 10,
      createdAtMs: undefined,
    });
    agy?.emit(
      updateOf({
        sessionUpdate: "tool_call",
        toolCallId: "pending",
        title: "Read",
        kind: "read",
        status: "pending",
      }),
    );
    say(agy, "Reading.");
    await barrier(agy);
    route.scene.prompts[0]?.resolve(END_TURN);
    await ended(route);
    issues.push(...blockGaps(route, ["text", "tool_use", "text"]));
    const boundary = route.shown.findIndex((line) => line.subtype === "compact_boundary");
    const first = route.shown.findIndex((line) => line.type === "assistant");
    if (first < 0 || first >= boundary) {
      issues.push("checkpoint preceded the earlier words");
    }
  });
  return [...issues, ...gaps, ...fields];
}

export { blockGaps, checkLostCall, checkStreamedSteer, parallelReads };
