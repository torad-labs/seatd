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
import { wasDrawn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";

/*
 * A person's turn on `agy` while commands it started run in the background, with no launch witness (the witness's
 * own are in `acp-turn-background-end.service.integration.test.ts`). `agy` keeps the person's prompt unanswered
 * until those commands finish, though it has replied. The rule: the Desktop turn ends at `agy`'s reply, since `agy`
 * writes no reply while a call of its runs in the foreground (`agy-reply-law.policy.ts`), and the person's next
 * message is given to `agy` at once. It holds however the transcript and the stream order what they say, whatever
 * words `agy` uses for the work it left running, and whether or not the translator can tell which call that work is.
 * What still holds a turn is in `acp-turn-background-hold.service.test.ts`.
 */

const SLEEP = "sleep 420";
const SECOND_SLEEP = "sleep 421";
const STATUS = "git status --short";
const CLEAN = "nothing to commit, working tree clean";
const REPLY = "Both are running; I will report when they finish.";
const CHECK = "Check the build";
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

test("the order seen with agy 1.5.32: the transcript says a command went to the background while only another command of its step is announced, and the stream announces it later; the turn ends at agy's reply, and the other command's card shows its own output", async () => {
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

test("a late schedule announcement never keeps the turn open past the reply", async () => {
  for (const schedule of SCHEDULES) {
    const { world, lines } = await openTurn();
    try {
      written(world, lines.planSchedule(CHECK, schedule.cron));
      written(world, lines.scheduled(schedule.words));
      world.agy.emit(scheduleAnnouncement("call-schedule", CHECK, schedule.cron));
      await waitUntil(() => wasDrawn(world, `"id":"call-schedule"`), "the schedule's card");
      await replied(world, lines, "The check is set.");
      expect(await nextMessageGoesIn(world), schedule.name).toBe(2);
    } finally {
      await closeTurn(world);
    }
  }
});

test("detached work releases the turn at the reply regardless of how or when ACP names the call", async () => {
  for (const [announcement, expected] of [
    ["early", [STILL_RUNNING]],
    ["late", [STILL_RUNNING]],
    ["missing", []],
  ] as const) {
    const { world, lines } = await openTurn();
    try {
      written(world, lines.plan([SLEEP]));
      if (announcement === "early") {
        await announced(world, "call-bg", SLEEP);
        written(world, lines.detached(SLEEP));
      } else {
        written(world, lines.background(SLEEP));
        if (announcement === "late") {
          await announced(world, "call-bg", SLEEP);
        }
      }
      await replied(world, lines, REPLY);
      expect(await nextMessageGoesIn(world), announcement).toBe(2);
      expect(answersTo(world.harness.emitted, "call-bg"), announcement).toEqual(
        expected.map((answer) => expect.stringContaining(answer)),
      );
    } finally {
      await closeTurn(world);
    }
  }
});

test("a late command result ends its row once, with a task report or with only the original call", async () => {
  for (const reported of [true, false]) {
    const { world, lines } = await openTurn();
    try {
      written(world, lines.plan([SLEEP]));
      const task = lines.nextTask();
      if (reported) {
        written(world, lines.background(SLEEP));
        await announced(world, "call-bg", SLEEP);
      } else {
        await announced(world, "call-bg", SLEEP);
        written(world, lines.detached(SLEEP));
      }
      await replied(world, lines, REPLY);
      await quiet(world);
      const { emitted } = world.harness;
      await waitUntil(() => resultsOf(emitted).length === 1, "the turn's end at agy's reply");
      answered(world, "call-bg", "slept");
      let owner = "call-bg";
      if (reported) {
        world.wakeup.emit({
          kind: "wakeup_message",
          sender: task,
          taskId: task,
          status: "completed",
          summary: "Command exited with code 0.",
        });
        owner = task;
      }
      await waitUntil(() => emitted.some(isEndOf(owner)), "Desktop told the command ended");
      expect(emitted.filter(isEndOf(owner)), owner).toHaveLength(1);
    } finally {
      await closeTurn(world);
    }
  }
});
