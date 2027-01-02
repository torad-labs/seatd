import { afterAll, expect, test } from "bun:test";
import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { assistantTexts, emitText, startHeldPollReply, waitQuiet } from "./_acp-end-turn-helpers.ts";
import { parsedRecord } from "./_acp-fake.ts";
import { endOwned, ownFolder } from "./_acp-owned-processes.ts";
import { endTurnFrameViolations } from "./_acp-session-end-turn-checks.ts";
import { waitUntil } from "./_acp-wait.ts";
import { appendTo, drivenWatchOf } from "./_acp-wakeup-watch-scene.ts";
import type { JsonRecord, JsonValue, WakeupTranscriptStep } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { createWakeupWatchPort } from "./acp-wakeup-watch.adapter.ts";

/*
 * One reply as agy records it while a background command holds the prompt. The short file can end Desktop's
 * turn before the driver speaks. Its missing 673 bytes include multi-byte characters.
 */

afterAll(endOwned);

const STEP = 1819;
const SIDE = 2048;
const HEAD = "a".repeat(SIDE);
const TAIL = "z".repeat(SIDE);
const ACCENTS = 336;
const MIDDLE = `${"é".repeat(ACCENTS)}!`;
const WHOLE = `${HEAD}${MIDDLE}${TAIL}`;
const CUT = `${HEAD}\n<truncated 673 bytes>\n${TAIL}`;
const SESSION = "agy-sess-1";
const POLL_MS = 60_000;
const SETTLE_MS = 50;
const FULL_WAIT_MS = 1000;

function lineOf(index: number, content: string, isCut = false): string {
  const fields: [string, JsonValue][] = [
    ["type", "PLANNER_RESPONSE"],
    ["step_index", index],
    ["status", "DONE"],
    ["content", content],
  ];
  if (isCut) {
    fields.push(["truncated_fields", ["content"]]);
  }
  const record = wireObject(fields);
  return `${JSON.stringify(record)}\n`;
}

async function readPreview(
  root: string,
  onStep: (step: WakeupTranscriptStep) => void,
  hasFull: boolean,
): Promise<void> {
  const logs = `${fixtureBrainOf(root)}/${SESSION}/.system_generated/logs`;
  await Bun.write(`${logs}/transcript.jsonl`, lineOf(STEP - 1, "earlier"));
  const full = `${logs}/transcript_full.jsonl`;
  await Bun.write(full, lineOf(STEP - 1, "wrong step") + lineOf(STEP, CUT, true));
  const { agy } = drivenWatchOf(root);
  let pending = hasFull;
  const lagging = {
    ...agy,
    whole: {
      ...agy.whole,
      readTranscript: async (
        ...args: Parameters<typeof agy.whole.readTranscript>
      ): ReturnType<typeof agy.whole.readTranscript> => {
        const slice = await agy.whole.readTranscript(...args);
        if (pending) {
          pending = false;
          await appendTo(full, lineOf(STEP, WHOLE));
        }
        return slice;
      },
    },
  };
  let fullWaitMs = 0;
  if (hasFull) {
    fullWaitMs = FULL_WAIT_MS;
  }
  const watch = createWakeupWatchPort(lagging, { pollMs: POLL_MS, fullWaitMs }).watch({
    agySessionId: SESSION,
    onStep,
  });
  try {
    await watch.resumeFromEnd();
    await appendTo(`${logs}/transcript.jsonl`, lineOf(STEP, CUT, true));
    await watch.pollNow?.();
  } finally {
    watch.stop();
  }
}

for (const [order, initial, hasFull] of [
  ["transcript first", "", true],
  ["stream first", WHOLE, true],
  ["partial stream", HEAD, true],
  ["missing full record", "", false],
  ["partial stream with missing full record", HEAD, false],
] as const) {
  test(`Desktop shows and saves one complete long reply with background work, ${order}`, async () => {
    const root = `/tmp/seatd-cut-reply-${crypto.randomUUID()}`;
    const release = ownFolder(root);
    const world = await startHeldPollReply(initial);
    const { harness, wakeup, agy } = world;
    try {
      await readPreview(root, wakeup.emit, hasFull);
      if (hasFull) {
        await wakeup.pollStarted;
      }
      if (initial.length < WHOLE.length) {
        emitText(agy, WHOLE.slice(initial.length, -TAIL.length));
        emitText(agy, TAIL);
      }
      await waitQuiet(harness, agy);
      world.turnTimer.advance(SETTLE_MS);
      wakeup.releasePoll();
      await waitUntil(() => harness.emitted.some((line) => line.type === "result"), order);
    } finally {
      wakeup.releasePoll();
      world.firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
      world.stdin.end();
      await world.running;
      release();
    }
    const saved = harness.transcriptLines.map(parsedRecord).filter((v): v is JsonRecord => v !== undefined);
    expect(assistantTexts(harness.emitted)).toEqual([WHOLE]);
    expect(assistantTexts(saved)).toEqual([WHOLE]);
    expect(endTurnFrameViolations(harness.emitted)).toEqual([]);
  });
}
