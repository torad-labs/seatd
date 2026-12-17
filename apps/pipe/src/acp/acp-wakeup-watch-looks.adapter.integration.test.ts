import { expect, test } from "bun:test";
import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { appendTo, drivenWatchOf, wakeupLine, wakeupSendersOf } from "./_acp-wakeup-watch-scene.ts";
import type { WakeupTranscriptStep } from "./acp.types.ts";
import { createWakeupWatchPort } from "./acp-wakeup-watch.adapter.ts";

/*
 * That a wakeup line `agy` writes at any moment around the person's turn is delivered once: by the look at the turn's
 * end when no other look read it first, and by the next look when it lands while one is under way. Every look reads
 * on from the one offset, one at a time, and what it keeps is fixed by who asks for it (`acp-wakeup-watch.adapter.ts`).
 * The directory watch is the scene's (`_acp-wakeup-watch-scene.ts`) and the fallback poll a minute away, so each look
 * named here is the one that reads.
 */

const LONG_POLL_MS = 60_000;
const EXPECTED_TURN_END_STEPS = 3;
const BOTH_WAKEUPS = 2;

async function removeTempDir(dir: string): Promise<void> {
  await Bun.$`rm -rf ${dir}`.quiet();
}

test("resumeFromEnd delivers the wakeups the person's turn left unread and passes over the turn's own reply", async () => {
  const root = `/tmp/seatd-wakeup-turn-end-${crypto.randomUUID()}`;
  const transcriptPath = `${fixtureBrainOf(root)}/conv-turn-end/.system_generated/logs/transcript.jsonl`;
  const base = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Initial" })}\n`;
  await Bun.write(transcriptPath, base);

  const steps: WakeupTranscriptStep[] = [];
  const watcher = createWakeupWatchPort(drivenWatchOf(root).agy, { pollMs: LONG_POLL_MS }).watch({
    agySessionId: "conv-turn-end",
    onStep: steps.push.bind(steps),
  });
  try {
    await watcher.resumeFromEnd();
    const duringTurn = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Live user turn" })}\n`;
    const bgRunning = `${JSON.stringify({
      type: "GENERIC",
      source: "MODEL",
      status: "RUNNING",
      content:
        "Tool is running as a background task with task id: conv-turn-end/task-99\nTask Description: build",
    })}\n`;
    const turnEnd = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Turn end" })}\n`;
    await appendTo(
      transcriptPath,
      `${duringTurn}${bgRunning}${wakeupLine("sub-mid", "Mid-turn done")}${wakeupLine("sub-gap", "Gap done")}${turnEnd}`,
    );
    await watcher.resumeFromEnd();
    expect(steps).toHaveLength(EXPECTED_TURN_END_STEPS);
    expect(steps[0]).toMatchObject({
      kind: "tool_result",
      status: "RUNNING",
      backgroundTaskId: "conv-turn-end/task-99",
    });
    expect(steps[1]).toMatchObject({ kind: "wakeup_message", sender: "sub-mid", summary: "Mid-turn done" });
    expect(steps[2]).toMatchObject({ kind: "wakeup_message", sender: "sub-gap", summary: "Gap done" });
  } finally {
    watcher.stop();
    await removeTempDir(root);
  }
});

test("a wakeup written while a look reads, just before resumeFromEnd, is delivered once, by the next look", async () => {
  const root = `/tmp/seatd-wakeup-under-way-${crypto.randomUUID()}`;
  const transcriptPath = `${fixtureBrainOf(root)}/conv-under-way/.system_generated/logs/transcript.jsonl`;
  await Bun.write(transcriptPath, `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Initial" })}\n`);

  const driven = drivenWatchOf(root);
  const steps: WakeupTranscriptStep[] = [];
  const watcher = createWakeupWatchPort(driven.agy, { pollMs: LONG_POLL_MS }).watch({
    agySessionId: "conv-under-way",
    onStep: steps.push.bind(steps),
  });
  try {
    await watcher.resumeFromEnd();
    await appendTo(transcriptPath, wakeupLine("sub-mid", "Mid-turn done"));
    // The watch reports the first wakeup, and its look measures the file and is held before it reads.
    const look = driven.holdNextRead();
    driven.raise();
    await look.reached;
    await appendTo(transcriptPath, wakeupLine("sub-gap", "Gap done"));
    const resumed = watcher.resumeFromEnd();
    look.letGo();
    await resumed;
    expect(wakeupSendersOf(steps)).toEqual(["sub-mid", "sub-gap"]);
  } finally {
    watcher.stop();
    await removeTempDir(root);
  }
});

test("a wakeup the watch reports while a look reads is delivered by the look that report begins", async () => {
  const root = `/tmp/seatd-wakeup-reported-${crypto.randomUUID()}`;
  const transcriptPath = `${fixtureBrainOf(root)}/conv-reported/.system_generated/logs/transcript.jsonl`;
  await Bun.write(transcriptPath, `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Initial" })}\n`);

  const driven = drivenWatchOf(root);
  const steps: WakeupTranscriptStep[] = [];
  const both = Promise.withResolvers<void>();
  // With the fallback poll a minute away, only the look the second report begins can deliver the second wakeup.
  const watcher = createWakeupWatchPort(driven.agy, { pollMs: LONG_POLL_MS }).watch({
    agySessionId: "conv-reported",
    onStep: (step: WakeupTranscriptStep): void => {
      steps.push(step);
      if (steps.length === BOTH_WAKEUPS) {
        both.resolve();
      }
    },
  });
  try {
    await watcher.resumeFromEnd();
    await appendTo(transcriptPath, wakeupLine("sub-first", "First done"));
    const look = driven.holdNextRead();
    driven.raise();
    await look.reached;
    await appendTo(transcriptPath, wakeupLine("sub-second", "Second done"));
    driven.raise();
    look.letGo();
    await both.promise;
    expect(wakeupSendersOf(steps)).toEqual(["sub-first", "sub-second"]);
  } finally {
    watcher.stop();
    await removeTempDir(root);
  }
});
