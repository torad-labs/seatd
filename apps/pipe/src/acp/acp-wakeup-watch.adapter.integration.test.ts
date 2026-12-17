import { expect, test } from "bun:test";
import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonValue, WakeupTranscriptStep } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { wireObject } from "./acp-json.policy.ts";
import { createWakeupWatchPort } from "./acp-wakeup-watch.adapter.ts";

/*
 * Integration test for `createWakeupWatchPort`: verifies Bun-native EOF seeking, pause during user turns,
 * and live delivery of newly appended `agy` `transcript.jsonl` wakeup lines across partial writes, appended as
 * `agy` does (a `Bun.write` truncates first, and a look between reads the shorter file as a rotation). That the
 * directory watch alone delivers them is in acp-wakeup-watch-events.adapter.integration.test.ts.
 */

const POLL_MS = 20;
const LONG_POLL_MS = 60_000;
const SETTLE_MS = 60;
const SLEEP_MS = 20;
const EXPECTED_PAUSED_STEPS = 3;
const READ_STEP = 7;
const LONG_BRIEF_SENTENCES = 400;

async function removeTempDir(dir: string): Promise<void> {
  await Bun.$`rm -rf ${dir}`.quiet();
}

async function appendTo(path: string, text: string): Promise<void> {
  await Bun.$`printf %s ${text} >> ${path}`.quiet();
}

test("tails newly appended wakeup lines after resumeFromEnd and skips lines written while paused", async () => {
  const root = `/tmp/seatd-wakeup-watch-${crypto.randomUUID()}`;
  const sessionId = "conv-wakeup-1";
  const transcriptPath = `${fixtureBrainOf(root)}/${sessionId}/.system_generated/logs/transcript.jsonl`;
  const initialContent = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Old user turn reply" })}\n`;
  await Bun.write(transcriptPath, initialContent);

  const steps: WakeupTranscriptStep[] = [];
  const port = createWakeupWatchPort(createTranslatorAgyState(root, "session"), { pollMs: POLL_MS });
  const watcher = port.watch({
    agySessionId: sessionId,
    onStep: steps.push.bind(steps),
  });
  try {
    await watcher.resumeFromEnd();
    await Bun.sleep(SETTLE_MS);
    expect(steps).toHaveLength(0);

    const wakeupLine = JSON.stringify({
      type: "SYSTEM_MESSAGE",
      content:
        '[Message] sender=conv-wakeup-1/task-7 content=Task id "conv-wakeup-1/task-7" finished with result:\nCommand exited with code 0.',
    });
    const replyLine = JSON.stringify({ type: "PLANNER_RESPONSE", content: "Background job done!" });
    const half = Math.floor(replyLine.length / 2);
    await appendTo(transcriptPath, `${wakeupLine}\n${replyLine.slice(0, half)}`);
    await waitUntil(() => steps.length === 1, "the first wakeup line", { pollMs: SLEEP_MS });
    await appendTo(transcriptPath, `${replyLine.slice(half)}\n`);
    await waitUntil(() => steps.length === 2, "the second wakeup line", { pollMs: SLEEP_MS });

    expect(steps[0]).toMatchObject({
      kind: "wakeup_message",
      taskId: "conv-wakeup-1/task-7",
      status: "completed",
    });
    expect(steps[1]).toMatchObject({ kind: "planner", content: "Background job done!" });
  } finally {
    watcher.stop();
    await removeTempDir(root);
  }
});

test("delivers wakeup [Message] completions during pause and before resumeFromEnd while skipping turn planners", async () => {
  const root = `/tmp/seatd-wakeup-paused-${crypto.randomUUID()}`;
  const transcriptPath = `${fixtureBrainOf(root)}/conv-paused/.system_generated/logs/transcript.jsonl`;
  const base = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Initial" })}\n`;
  await Bun.write(transcriptPath, base);

  const steps: WakeupTranscriptStep[] = [];
  const port = createWakeupWatchPort(createTranslatorAgyState(root, "session"), { pollMs: POLL_MS });
  const watcher = port.watch({
    agySessionId: "conv-paused",
    onStep: steps.push.bind(steps),
  });
  try {
    await watcher.resumeFromEnd();
    watcher.pause();
    const duringTurn = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Live user turn" })}\n`;
    const bgRunning = `${JSON.stringify({
      type: "GENERIC",
      source: "MODEL",
      status: "RUNNING",
      content:
        "Tool is running as a background task with task id: conv-paused/task-99\nTask Description: build",
    })}\n`;
    const midMsg = `${JSON.stringify({ type: "SYSTEM_MESSAGE", content: "[Message] sender=sub-mid content=Mid-turn done" })}\n`;
    await appendTo(transcriptPath, `${duringTurn}${bgRunning}${midMsg}`);
    await waitUntil(() => steps.length === 2, "the second wakeup line", { pollMs: SLEEP_MS });
    const gapMsg = `${JSON.stringify({ type: "SYSTEM_MESSAGE", content: "[Message] sender=sub-gap content=Gap done" })}\n`;
    const gapPlanner = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Turn end" })}\n`;
    await appendTo(transcriptPath, `${gapMsg}${gapPlanner}`);
    await watcher.resumeFromEnd();
    await Bun.sleep(SETTLE_MS);
    expect(steps).toHaveLength(EXPECTED_PAUSED_STEPS);
    expect(steps[0]).toMatchObject({
      kind: "tool_result",
      status: "RUNNING",
      backgroundTaskId: "conv-paused/task-99",
    });
    expect(steps[1]).toMatchObject({ kind: "wakeup_message", sender: "sub-mid", summary: "Mid-turn done" });
    expect(steps[2]).toMatchObject({ kind: "wakeup_message", sender: "sub-gap", summary: "Gap done" });
  } finally {
    watcher.stop();
    await removeTempDir(root);
  }
});

test("pollNow immediately flushes newly appended transcript steps without waiting for interval", async () => {
  const root = `/tmp/seatd-wakeup-pollnow-${crypto.randomUUID()}`;
  const transcriptPath = `${fixtureBrainOf(root)}/conv-pollnow/.system_generated/logs/transcript.jsonl`;
  await Bun.write(transcriptPath, `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Old" })}\n`);

  const steps: WakeupTranscriptStep[] = [];
  const watcher = createWakeupWatchPort(createTranslatorAgyState(root, "session"), {
    pollMs: LONG_POLL_MS,
  }).watch({
    agySessionId: "conv-pollnow",
    onStep: (step: WakeupTranscriptStep): void => {
      steps.push(step);
    },
  });
  try {
    await watcher.resumeFromEnd();
    await Bun.write(
      transcriptPath,
      `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Old" })}\n${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Caught immediately" })}\n`,
    );
    await watcher.pollNow?.();
    expect(steps).toEqual([
      { kind: "planner", thinking: "", content: "Caught immediately", toolCalls: [], usage: undefined },
    ]);
  } finally {
    watcher.stop();
    await removeTempDir(root);
  }
});

test("attaches watcher cleanly when transcript directory appears after initial resumeFromEnd", async () => {
  const root = `/tmp/seatd-wakeup-late-dir-${crypto.randomUUID()}`;
  await Bun.$`mkdir -p ${root}`.quiet();
  const transcriptPath = `${fixtureBrainOf(root)}/conv-late/.system_generated/logs/transcript.jsonl`;
  const steps: WakeupTranscriptStep[] = [];
  const watcher = createWakeupWatchPort(createTranslatorAgyState(root, "session"), { pollMs: POLL_MS }).watch(
    {
      agySessionId: "conv-late",
      onStep: (step: WakeupTranscriptStep): void => {
        steps.push(step);
      },
    },
  );
  try {
    await watcher.resumeFromEnd();
    await Bun.write(
      transcriptPath,
      `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Created late" })}\n`,
    );
    await waitUntil(() => steps.length === 1, "the first wakeup line", { pollMs: SLEEP_MS });
    expect(steps[0]).toMatchObject({ kind: "planner", content: "Created late" });
  } finally {
    watcher.stop();
    await removeTempDir(root);
  }
});

/** A `USER_INPUT` line as `agy` writes it, cut short when it says so. */
function readLine(read: {
  readonly stepIndex: number;
  readonly content: string;
  readonly isCut?: boolean;
}): string {
  const fields: [string, JsonValue][] = [
    ["type", "USER_INPUT"],
    ["step_index", read.stepIndex],
    ["content", read.content],
  ];
  if (read.isCut === true) {
    fields.push(["truncated_fields", ["content"]]);
  }
  return `${JSON.stringify(wireObject(fields))}\n`;
}

test("a read agy writes is delivered by a look that passes over the turn's own replies", async () => {
  const root = `/tmp/seatd-wakeup-read-${crypto.randomUUID()}`;
  const transcriptPath = `${fixtureBrainOf(root)}/conv-read/.system_generated/logs/transcript.jsonl`;
  const base = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Initial" })}\n`;
  await Bun.write(transcriptPath, base);

  const steps: WakeupTranscriptStep[] = [];
  const watcher = createWakeupWatchPort(createTranslatorAgyState(root, "session"), {
    pollMs: LONG_POLL_MS,
  }).watch({
    agySessionId: "conv-read",
    onStep: (step: WakeupTranscriptStep): void => {
      steps.push(step);
    },
  });
  try {
    await watcher.resumeFromEnd();
    // From here every look passes over the turn's own steps, whichever of them reads the lines first.
    watcher.pause();
    const reply = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "The turn's last reply" })}\n`;
    const content = "<USER_REQUEST>\nAlso write a report\n</USER_REQUEST>";
    await Bun.write(transcriptPath, `${base}${reply}${readLine({ stepIndex: READ_STEP, content })}`);
    await watcher.resumeFromEnd();

    expect(steps).toEqual([{ kind: "user_input", stepIndex: READ_STEP, content, isTruncated: false }]);
  } finally {
    watcher.stop();
    await removeTempDir(root);
  }
});

test("a read agy cut short is delivered whole from the full transcript, and as cut when it is not there", async () => {
  const root = `/tmp/seatd-wakeup-cut-read-${crypto.randomUUID()}`;
  const logs = `${fixtureBrainOf(root)}/conv-cut/.system_generated/logs`;
  const base = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Initial" })}\n`;
  await Bun.write(`${logs}/transcript.jsonl`, base);
  const whole = `<USER_REQUEST>\n${"A long brief. ".repeat(LONG_BRIEF_SENTENCES)}\n</USER_REQUEST>`;
  const cut = "<USER_REQUEST>\nA long brief. A lo…";
  await Bun.write(`${logs}/transcript_full.jsonl`, readLine({ stepIndex: READ_STEP, content: whole }));

  const steps: WakeupTranscriptStep[] = [];
  const watcher = createWakeupWatchPort(createTranslatorAgyState(root, "session"), {
    pollMs: LONG_POLL_MS,
  }).watch({
    agySessionId: "conv-cut",
    onStep: (step: WakeupTranscriptStep): void => {
      steps.push(step);
    },
  });
  try {
    await watcher.resumeFromEnd();
    const inFull = readLine({ stepIndex: READ_STEP, content: cut, isCut: true });
    const notInFull = readLine({ stepIndex: READ_STEP + 1, content: cut, isCut: true });
    await Bun.write(`${logs}/transcript.jsonl`, `${base}${inFull}${notInFull}`);
    await watcher.pollNow?.();

    expect(steps).toEqual([
      { kind: "user_input", stepIndex: READ_STEP, content: whole, isTruncated: false },
      { kind: "user_input", stepIndex: READ_STEP + 1, content: cut, isTruncated: true },
    ]);
  } finally {
    watcher.stop();
    await removeTempDir(root);
  }
});

test("delivers timestamped GENERIC DONE spawn and [Message] in one paused chunk while skipping plain DONE", async () => {
  const root = `/tmp/seatd-wakeup-subagent-${crypto.randomUUID()}`;
  const transcriptPath = `${fixtureBrainOf(root)}/conv-sub/.system_generated/logs/transcript.jsonl`;
  const base = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Initial" })}\n`;
  await Bun.write(transcriptPath, base);
  const steps: WakeupTranscriptStep[] = [];
  const watcher = createWakeupWatchPort(createTranslatorAgyState(root, "session"), {
    pollMs: LONG_POLL_MS,
  }).watch({
    agySessionId: "conv-sub",
    onStep: (step: WakeupTranscriptStep): void => {
      steps.push(step);
    },
  });
  try {
    await watcher.resumeFromEnd();
    watcher.pause();
    const id = "78f13b4c-28da-4c74-94c4-483b1a7c501c";
    const lines = [
      JSON.stringify({ type: "GENERIC", source: "MODEL", status: "DONE", content: "ok" }),
      JSON.stringify({
        type: "GENERIC",
        source: "MODEL",
        status: "DONE",
        content: `Created At: 2026-12-11T14:47:56-06:00\nCompleted At: 2026-12-11T14:47:59-06:00\nCreated the following subagent:\n{"conversationId":"${id}"}`,
      }),
      JSON.stringify({ type: "SYSTEM_MESSAGE", content: `[Message] sender=${id} content=Subagent finished` }),
    ].join("\n");
    await Bun.write(transcriptPath, `${base}${lines}\n`);
    await watcher.resumeFromEnd();
    expect(steps).toMatchObject([
      { kind: "tool_result", status: "DONE", subagentConversationId: id },
      { kind: "wakeup_message", sender: id, status: "completed", summary: "Subagent finished" },
    ]);
  } finally {
    watcher.stop();
    await removeTempDir(root);
  }
});
