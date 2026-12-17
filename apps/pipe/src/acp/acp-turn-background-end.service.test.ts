import { expect, test } from "bun:test";
import {
  announced,
  answered,
  answersTo,
  replied,
  resultsOf,
  scheduleAnnouncement,
  written,
} from "./_acp-background-turn-scene.ts";
import {
  closeTurn,
  nextMessageGoesIn,
  openTurn,
  quiet,
  STILL_RUNNING,
} from "./_acp-background-turn-world.ts";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { wasDrawn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";

/*
 * A person's turn on `agy` while commands it started run in the background, with no launch witness (the witness's
 * own are in `acp-turn-background-end.service.integration.test.ts`). `agy` keeps the person's `session/prompt` open
 * until those commands finish, though it has replied. The rule: the Desktop turn ends at `agy`'s reply, since `agy`
 * writes no reply while a call of its runs in the foreground (`agy-reply-law.policy.ts`), and the person's next
 * message is given to `agy` at once. It holds however the transcript and the ACP stream order what they say, whatever
 * words `agy` uses for the work it left running, and whether or not the translator can tell which call that work is.
 * What still holds a turn is in `acp-turn-background-hold.service.test.ts`.
 */

const SLEEP = "sleep 420";
const SECOND_SLEEP = "sleep 421";
const STATUS = "git status --short";
const CLEAN = "nothing to commit, working tree clean";
const REPLY = "Both are running; I will report when they finish.";
const CHECK = "Check the build";
/** Past any test here: a turn that ends ended without waiting for the reply to settle. */
const NEVER_SETTLES_MS = 600_000;
/** The two wordings of `agy`'s scheduler: a one-shot timer and a recurring cron. */
const SCHEDULES = [
  { name: "timer", words: `Timer: 4m, Prompt: ${CHECK}`, cron: undefined },
  { name: "cron", words: `Cron: 25 * * * *, Prompt: ${CHECK}`, cron: "25 * * * *" },
] as const;

function isEndOf(callId: string): (line: JsonRecord) => boolean {
  return (line: JsonRecord): boolean =>
    line.subtype === "task_notification" &&
    line.status === "completed" &&
    JSON.stringify(line).includes(callId);
}

test("the order seen with agy 1.5.32: the transcript says a command went to the background while only another command of its step is announced, and ACP announces it later; the turn ends at agy's reply, and the other command's card shows its own output", async () => {
  const { world, lines } = await openTurn();
  try {
    written(world, lines.plan([SLEEP, STATUS]));
    await announced(world, "call-fg", STATUS);
    written(world, lines.background(SLEEP));
    await announced(world, "call-bg", SLEEP);
    answered(world, "call-fg", CLEAN);
    written(world, lines.finish(CLEAN));
    await replied(world, lines, REPLY);
    expect(await nextMessageGoesIn(world)).toBe(2);
    expect(answersTo(world.harness.emitted, "call-fg")).toEqual([expect.stringContaining(CLEAN)]);
    expect(answersTo(world.harness.emitted, "call-bg")).toEqual([expect.stringContaining(STILL_RUNNING)]);
  } finally {
    await closeTurn(world);
  }
});

test("two commands of one step both go to the background: the turn ends at agy's reply", async () => {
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
    await closeTurn(world);
  }
});

for (const schedule of SCHEDULES) {
  test(`a ${schedule.name} agy sets, announced only after its transcript says it is set: the turn ends at agy's reply`, async () => {
    const { world, lines } = await openTurn();
    try {
      written(world, lines.planSchedule(CHECK, schedule.cron));
      written(world, lines.scheduled(schedule.words));
      world.agy.emit(scheduleAnnouncement("call-schedule", CHECK, schedule.cron));
      await waitUntil(() => wasDrawn(world, `"id":"call-schedule"`), "the schedule's card");
      await replied(world, lines, "The check is set.");
      expect(await nextMessageGoesIn(world)).toBe(2);
    } finally {
      await closeTurn(world);
    }
  });
}

test("a command agy says still runs in words the translator has never seen: the turn still ends at agy's reply, and the command's card does not spin", async () => {
  const { world, lines } = await openTurn();
  try {
    written(world, lines.plan([SLEEP]));
    await announced(world, "call-bg", SLEEP);
    written(world, lines.detached(SLEEP));
    await replied(world, lines, REPLY);
    expect(await nextMessageGoesIn(world)).toBe(2);
    expect(answersTo(world.harness.emitted, "call-bg")).toEqual([expect.stringContaining(STILL_RUNNING)]);
  } finally {
    await closeTurn(world);
  }
});

test("the transcript says a command went to the background before agy announces it: the turn ends at agy's reply", async () => {
  const { world, lines } = await openTurn();
  try {
    written(world, lines.plan([SLEEP]));
    written(world, lines.background(SLEEP));
    await announced(world, "call-bg", SLEEP);
    await replied(world, lines, REPLY);
    expect(await nextMessageGoesIn(world)).toBe(2);
  } finally {
    await closeTurn(world);
  }
});

test("the same, when agy announces nothing of the command before its reply", async () => {
  const { world, lines } = await openTurn();
  try {
    written(world, lines.plan([SLEEP]));
    written(world, lines.background(SLEEP));
    await replied(world, lines, REPLY);
    expect(await nextMessageGoesIn(world)).toBe(2);
  } finally {
    await closeTurn(world);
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
    await quiet(world);
    await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
    answered(world, "call-bg", "slept");
    world.wakeup.emit({
      kind: "wakeup_message",
      sender: task,
      taskId: task,
      status: "completed",
      summary: "Command exited with code 0.",
    });
    const isEnd = (line: JsonRecord): boolean =>
      line.subtype === "task_notification" && line.status === "completed";
    await waitUntil(() => world.harness.emitted.some(isEnd), "Desktop told the command ended");
    expect(world.harness.emitted.some(isEnd)).toBe(true);
  } finally {
    await closeTurn(world);
  }
});

test("a command whose card the turn's end left open is shown to end when agy answers it after the turn", async () => {
  const { world, lines } = await openTurn();
  try {
    written(world, lines.plan([SLEEP]));
    await announced(world, "call-bg", SLEEP);
    written(world, lines.detached(SLEEP));
    await replied(world, lines, REPLY);
    await quiet(world);
    await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
    answered(world, "call-bg", "slept");
    await waitUntil(() => world.harness.emitted.some(isEndOf("call-bg")), "Desktop told the command ended");
    expect(world.harness.emitted.filter(isEndOf("call-bg"))).toHaveLength(1);
  } finally {
    await closeTurn(world);
  }
});

test("Desktop said a message waits before agy's reply: the turn ends at the reply with no settle wait", async () => {
  const { world, lines } = await openTurn(NEVER_SETTLES_MS);
  try {
    world.stdin.push(controlLine("wait-1", { subtype: "set_message_waiting", waiting: true }));
    await waitUntil(
      () => findControlReply(world.harness.emitted, "wait-1") !== undefined,
      "the waiting answered",
    );
    await replied(world, lines, "Woke the subagent; it reports later.");
    await quiet(world);
    await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
    expect(resultsOf(world.harness.emitted)).toHaveLength(1);
  } finally {
    await closeTurn(world);
  }
});
