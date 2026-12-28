import { expect, test } from "bun:test";
import { runAgyDesktop } from "../stream/pipe-agy-desktop.service.ts";
import { askOf, type FakeAgy } from "./_acp-fake-connection.ts";
import {
  armRepeating,
  armSchedule,
  callTool,
  openCardOf,
  openWorld,
  type ScheduleWorld,
  stoppedRowsOf,
  stopRow,
  twoSchedulesOf,
} from "./_acp-owned-schedules-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { parseJsonRecordLine, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { isScheduleDescription } from "./acp-open-tools.policy.ts";

const TWO_PROMPTS = 2;
const FOLLOW_UP = "Is the chat still open?";

function textOf(reply: JsonRecord): string {
  return JSON.stringify(recordField(reply, "result") ?? {});
}

const AUTHOR_MARKS: readonly string[] = ["isSynthetic", "isMeta", "origin", "wakeupSource"];

/** What a frame or a transcript row says of its message's author; null when there is no such line. */
function authorMarksOf(line: JsonRecord | undefined): JsonRecord | null {
  if (line === undefined) {
    return null;
  }
  return wireObject(AUTHOR_MARKS.map((mark) => [mark, line[mark]] as const));
}

/**
 * What the frame and the transcript row of the wake-up of the schedule whose prompt is `prompt` say of its author,
 * and whether the message the person did type is recorded as one nobody typed.
 */
function wakeOf(world: ScheduleWorld, prompt: string): JsonRecord {
  const isWake = (line: JsonRecord): boolean =>
    line.type === "user" && JSON.stringify(line.message).includes(prompt);
  const recorded: JsonRecord[] = [];
  for (const raw of world.transcriptLines) {
    const line = parseJsonRecordLine(raw);
    if (line !== undefined) {
      recorded.push(line);
    }
  }
  const typed = recorded.find((line) => JSON.stringify(line.message).includes(FOLLOW_UP));
  return {
    shown: authorMarksOf(world.emitted.find(isWake)),
    recorded: authorMarksOf(recorded.find(isWake)),
    isTypedMarkedMeta: typed?.isMeta === true,
  };
}

/**
 * A wake-up as Claude Code marks one, which Claude Desktop draws as a trigger line: `isMeta` and what woke the
 * session, and no `origin`, on the frame and on the transcript row alike. The typed message stays the person's.
 */
const WAKE_AS_TRIGGER: JsonRecord = {
  shown: { isMeta: true, wakeupSource: "schedule_wakeup" },
  recorded: { isMeta: true, wakeupSource: "schedule_wakeup" },
  isTypedMarkedMeta: false,
};

test("Desktop can send a message and stop one of two Seatd-owned schedules", async () => {
  const world = await openWorld();
  const { agy, bridge, emitted, stdin, wakeups } = world;
  try {
    await armSchedule(bridge, "Alpha wakeup");
    await armSchedule(bridge, "Beta wakeup");
    const [alpha, beta] = twoSchedulesOf(world);

    stdin.push({ type: "user", uuid: "follow-up", message: { role: "user", content: FOLLOW_UP } });
    await waitUntil(() => emitted.some((line) => line.type === "result"));
    const beforeStop = agy.calls.filter(({ method }) => method === "prompt");
    expect(beforeStop).toHaveLength(1);
    expect(JSON.stringify(beforeStop)).toContain(FOLLOW_UP);

    expect(await stopRow(world, alpha)).toMatchObject({ response: { subtype: "success" } });
    expect(stoppedRowsOf(world)).toEqual([alpha]);

    expect(emitted.findLast((line) => line.subtype === "background_tasks_changed")).toMatchObject({
      tasks: [wireObject([["task_id", beta]])],
    });
    for (const wake of [...wakeups]) {
      wake();
    }
    const prompts = (): FakeAgy["calls"] => agy.calls.filter(({ method }) => method === "prompt");
    await waitUntil(() => prompts().length === TWO_PROMPTS);
    expect(JSON.stringify(prompts().at(-1))).toContain("Beta wakeup");
    expect(JSON.stringify(prompts())).not.toContain("Alpha wakeup");
    expect(agy.calls.some(({ method }) => method === "stop")).toBe(false);
  } finally {
    stdin.end();
    await world.running;
  }
  // The wake-up is the schedule's, not the person's: its frame and its transcript row both say so, alike.
  expect(wakeOf(world, "Beta wakeup")).toEqual(WAKE_AS_TRIGGER);
});

test("Claude Desktop is shown a schedule's wake-up with the marks its transcript row has", async () => {
  const world = await openWorld(runAgyDesktop);
  const { agy, bridge, emitted, stdin, wakeups } = world;
  try {
    await armSchedule(bridge, "Gamma wakeup");
    stdin.push({ type: "user", uuid: "follow-up", message: { role: "user", content: FOLLOW_UP } });
    await waitUntil(() => emitted.some((line) => line.type === "result"));
    for (const wake of [...wakeups]) {
      wake();
    }
    await waitUntil(() => agy.calls.filter(({ method }) => method === "prompt").length === TWO_PROMPTS);
  } finally {
    stdin.end();
    await world.running;
  }
  // Desktop never sent this message, so what it is shown is made from what the session says of it.
  expect(wakeOf(world, "Gamma wakeup")).toEqual(WAKE_AS_TRIGGER);
});

test("a Seatd-owned schedule is shown as a wakeup, never as one of agy's own schedule steps", async () => {
  const world = await openWorld();
  try {
    await armSchedule(world.bridge, "Alpha wakeup");
    await callTool(world.bridge, "schedule", { cron: "25 * * * *", prompt: "Beta wakeup" });
    const shown = world.emitted
      .filter((line) => line.subtype === "task_started")
      .map((line) => stringField(line, "description") ?? "");
    expect(shown).toEqual(["Wakeup in 1s", "Wakeup on cron 25 * * * *"]);
    // agy's own steps are told by these labels, and a stop of such a step is refused as one nothing can cancel.
    expect(shown.filter(isScheduleDescription)).toEqual([]);
  } finally {
    world.stdin.end();
    await world.running;
  }
});

test("Gemini can list its Seatd-owned schedules and cancel one by its id", async () => {
  const world = await openWorld();
  const { bridge, stdin, wakeups } = world;
  try {
    expect(textOf(await callTool(bridge, "list_schedules", {}))).toContain("No schedule is running.");
    await armSchedule(bridge, "Alpha wakeup");
    await armSchedule(bridge, "Beta wakeup");
    const [alpha, beta] = twoSchedulesOf(world);
    const listed = textOf(await callTool(bridge, "list_schedules", {}));
    expect(listed).toContain(alpha);
    expect(listed).toContain("Beta wakeup");

    expect(textOf(await callTool(bridge, "cancel_schedule", { id: alpha }))).toContain(
      `Cancelled schedule ${alpha}`,
    );
    expect(stoppedRowsOf(world)).toEqual([alpha]);
    expect(wakeups.size).toBe(1);
    const after = textOf(await callTool(bridge, "list_schedules", {}));
    expect(after).not.toContain(alpha);
    expect(after).toContain(beta);

    expect((await callTool(bridge, "cancel_schedule", { id: alpha })).error).toBeDefined();
  } finally {
    stdin.end();
    await world.running;
  }
});

test("a Stop of a schedule withdraws the wake-up of it that already waits, and never another schedule's", async () => {
  const world = await openWorld();
  const { agy, bridge, emitted, stdin, wakeups } = world;
  try {
    await armRepeating(bridge, "Alpha wakeup");
    await armRepeating(bridge, "Beta wakeup");
    const [alpha, beta] = twoSchedulesOf(world);
    stdin.push({ type: "user", uuid: "follow-up", message: { role: "user", content: FOLLOW_UP } });
    await waitUntil(() => emitted.some((line) => line.type === "result"));
    // A card of `agy`'s holds every message behind it: both schedules fire, and their wake-ups wait.
    agy.emit(askOf({ toolCallId: "perm-1", title: "rm", kind: "execute" }));
    const card = await openCardOf(world);
    for (const wake of [...wakeups]) {
      wake();
    }

    expect(await stopRow(world, alpha)).toMatchObject({ response: { subtype: "success" } });
    expect(stoppedRowsOf(world)).toEqual([alpha]);

    // The card is answered, and what still waits is given to `agy`: Beta's wake-up, and nothing of Alpha's.
    const answered = wireObject([
      ["subtype", "success"],
      ["request_id", card],
      ["response", { behavior: "deny", message: "No." }],
    ]);
    stdin.push({ type: "control_response", response: answered });
    const prompts = (): string => JSON.stringify(agy.calls.filter(({ method }) => method === "prompt"));
    await waitUntil(() => prompts().includes("Beta wakeup"));
    expect(prompts()).not.toContain("Alpha wakeup");
    expect(emitted.findLast((line) => line.subtype === "background_tasks_changed")).toMatchObject({
      tasks: [wireObject([["task_id", beta]])],
    });
  } finally {
    stdin.end();
    await world.running;
  }
});
