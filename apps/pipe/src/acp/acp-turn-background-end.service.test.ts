import { expect, test } from "bun:test";
import {
  announced,
  answered,
  answersTo,
  replied,
  resultsOf,
  type TranscriptLines,
  transcriptLines,
  written,
} from "./_acp-background-turn-scene.ts";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import {
  createSteerableAgy,
  promptCalls,
  queueFollowUp,
  SETTLE_MS,
  type SteerWorld,
  startTurn,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";

/*
 * A person's turn on `agy` while commands it started run in the background. `agy` keeps the person's
 * `session/prompt` open until those commands finish, though it has replied. The rule: the Desktop turn ends at
 * `agy`'s reply whenever everything still open is a command `agy` itself reports as a running background task, in
 * every order its transcript and its ACP stream arrive in, for any number of commands in one step, with or without
 * the launch witness (none here; `acp-turn-background-end.service.integration.test.ts` has it); and the person's next
 * message is given to `agy` at once. Once Desktop says a person's message waits, the turn ends as soon as the reply can
 * end it, with no settle wait. A foreground command `agy` has not answered still holds the turn.
 *
 * The settle wait is set past any test here, so a turn that ends ended for the rule, not because time passed.
 */

const NEVER_SETTLES_MS = 600_000;
const SLEEP = "sleep 420";
const SECOND_SLEEP = "sleep 421";
const STATUS = "git status --short";
const CLEAN = "nothing to commit, working tree clean";
const REPLY = "Both are running; I will report when they finish.";
/** Long enough for a turn the translator would end now to have ended. */
const QUIET_MS = 50;

interface Turn {
  readonly world: SteerWorld;
  readonly lines: TranscriptLines;
}

async function openTurn(): Promise<Turn> {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => ({ kind: "result", result: { stopReason: "end_turn" } }));
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true, replySettleMs: NEVER_SETTLES_MS });
  return { world, lines: transcriptLines() };
}

async function close(world: SteerWorld): Promise<void> {
  world.firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await Bun.sleep(SETTLE_MS);
  world.stdin.end();
  await world.running;
}

/**
 * What a person sees after `agy` replied: the turn ended, and the message they send next is given to `agy`. Says how
 * many prompts `agy` was given by then: the turn's and that message's.
 */
async function nextMessageGoesIn(world: SteerWorld): Promise<number> {
  await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
  queueFollowUp(world);
  await waitUntil(() => promptCalls(world.agy).length === 2, "the next message given to agy");
  return promptCalls(world.agy).length;
}

test("(a) the transcript says a command went to the background before agy announces it: the turn ends at agy's reply", async () => {
  const { world, lines } = await openTurn();
  try {
    written(world, lines.plan([SLEEP]));
    written(world, lines.background(SLEEP));
    await announced(world, "call-bg", SLEEP);
    await replied(world, lines, REPLY);
    expect(await nextMessageGoesIn(world)).toBe(2);
  } finally {
    await close(world);
  }
});

test("(a) the same, when agy announces the command only after its reply", async () => {
  const { world, lines } = await openTurn();
  try {
    written(world, lines.plan([SLEEP]));
    written(world, lines.background(SLEEP));
    await replied(world, lines, REPLY);
    expect(await nextMessageGoesIn(world)).toBe(2);
  } finally {
    await close(world);
  }
});

test("(b) one step runs a command in the foreground and sends another to the background: the turn ends at agy's reply, and the foreground card shows its own output", async () => {
  const { world, lines } = await openTurn();
  try {
    written(world, lines.plan([SLEEP, STATUS]));
    await announced(world, "call-fg", STATUS);
    // Read while only the foreground command is announced: the backgrounded one is announced seconds later.
    written(world, lines.background(SLEEP));
    await announced(world, "call-bg", SLEEP);
    answered(world, "call-fg", CLEAN);
    written(world, lines.finish(CLEAN));
    await replied(world, lines, REPLY);
    expect(await nextMessageGoesIn(world)).toBe(2);
    expect(answersTo(world.harness.emitted, "call-fg")).toEqual([expect.stringContaining(CLEAN)]);
  } finally {
    await close(world);
  }
});

test("(c) two commands of one step both go to the background: the turn ends at agy's reply", async () => {
  const { world, lines } = await openTurn();
  try {
    written(world, lines.plan([SLEEP, SECOND_SLEEP]));
    await announced(world, "call-1", SLEEP);
    await announced(world, "call-2", SECOND_SLEEP);
    written(world, lines.background(SLEEP));
    written(world, lines.background(SECOND_SLEEP));
    await replied(world, lines, REPLY);
    expect(await nextMessageGoesIn(world)).toBe(2);
  } finally {
    await close(world);
  }
});

test("a foreground command agy has not answered yet holds the turn past its reply, though another command of its step went to the background", async () => {
  const { world, lines } = await openTurn();
  try {
    written(world, lines.plan([SLEEP, STATUS]));
    written(world, lines.background(SLEEP));
    await announced(world, "call-fg", STATUS);
    written(world, lines.finish(CLEAN));
    await replied(world, lines, REPLY);
    await Bun.sleep(QUIET_MS);
    const resultsWhileOpen = resultsOf(world.harness.emitted).length;
    answered(world, "call-fg", CLEAN);
    await waitUntil(
      () => resultsOf(world.harness.emitted).length === 1,
      "the turn's end once the foreground command is answered",
    );
    expect(resultsWhileOpen).toBe(0);
    expect(answersTo(world.harness.emitted, "call-fg")).toEqual([expect.stringContaining(CLEAN)]);
  } finally {
    await close(world);
  }
});

test("a command that went to the background and ends after the turn ended at agy's reply is still shown to have ended", async () => {
  const { world, lines } = await openTurn();
  try {
    written(world, lines.plan([SLEEP]));
    const task = lines.nextTask();
    written(world, lines.background(SLEEP));
    await announced(world, "call-bg", SLEEP);
    await replied(world, lines, REPLY);
    await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
    answered(world, "call-bg", "slept");
    world.wakeup.emit({
      kind: "wakeup_message",
      sender: task,
      taskId: task,
      status: "completed",
      summary: "Command exited with code 0.",
    });
    const isEnd = (line: Record<string, unknown>): boolean =>
      line.subtype === "task_notification" && line.status === "completed";
    await waitUntil(() => world.harness.emitted.some(isEnd), "Desktop told the command ended");
    expect(world.harness.emitted.some(isEnd)).toBe(true);
  } finally {
    await close(world);
  }
});

test("(e) Desktop said a message waits before agy's reply: the turn ends at the reply with no settle wait", async () => {
  const { world, lines } = await openTurn();
  try {
    world.stdin.push(controlLine("wait-1", { subtype: "set_message_waiting", waiting: true }));
    await waitUntil(
      () => findControlReply(world.harness.emitted, "wait-1") !== undefined,
      "the waiting answered",
    );
    await replied(world, lines, "Woke the subagent; it reports later.");
    await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
    expect(resultsOf(world.harness.emitted)).toHaveLength(1);
  } finally {
    await close(world);
  }
});
