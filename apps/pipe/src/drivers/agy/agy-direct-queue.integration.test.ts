import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { isStoppedResult } from "../../acp/acp-stop-reason.policy.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { desktopKeys } from "../../translators/desktop-keys.policy.ts";
import {
  liveEditor,
  type OwnershipScene,
  panel,
  queue,
  row,
  said,
  scene,
} from "./_ownership-scene.adapter.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";

const { writeFileSync }: typeof fixture = fixture;
const LAST_STEP = 3;
/** AGY calls a tool at this step, and so goes on with its answer. */
const works = (step: number): string => {
  const calls = [{ name: "run_command", args: {} }];
  return `${JSON.stringify({ ...JSON.parse(said("", step)), [wireNames.toolCalls]: calls })}\n`;
};

/** One answer in progress and two messages AGY holds queued behind it. */
function held(s: OwnershipScene): ReturnType<typeof liveEditor> & { ids: [string, string, string] } {
  const editor = liveEditor(s);
  const first = user(crypto.randomUUID(), "first");
  const second = user(crypto.randomUUID(), "B", "next");
  const third = user(crypto.randomUUID(), "C", "next");
  queue(s, editor.live, [first, second, third]);
  return { ...editor, ids: [first.id, second.id, third.id] };
}
const results = (s: OwnershipScene): JsonRecord[] => s.frames.filter((f) => f.type === "result");
const started = (s: OwnershipScene): unknown[] =>
  s.frames.filter((f) => f.state === "started").map((f) => f.command_uuid);
/** The messages Desktop was told are over, which it otherwise keeps as ones it may have to send again. */
const over = (s: OwnershipScene): unknown[] =>
  s.frames.filter((f) => f.state === "completed").map((f) => f.command_uuid);
function ended(s: OwnershipScene, terminationReason = "NO_TOOL_CALL"): void {
  receiveHook(s.wall, {
    payload: {
      conversationId: "owned",
      hookEventName: "Stop",
      fullyIdle: true,
      terminationReason,
    },
    gone: new Promise<void>(() => undefined),
    answer: (): void => undefined,
  });
}

test("AGY's send-now key cuts off its answer: Desktop hears that once, then one reply for the messages sent as one", async () => {
  const s = scene();
  try {
    const { file, live, ids } = held(s);
    const [first, second, third] = ids;
    writeFileSync(file, row("first", 0));
    live(["B", "C"]);
    expect(started(s)).toEqual([first]);
    const now = {
      type: "control_request",
      name: "update_queued_message",
      id: "now",
      payload: { [desktopKeys.messageUuid]: second, priority: "now" },
    } as const;
    expect(await s.control(now)).toBe("local");
    expect(s.writes.at(-1)).toBe("\x1bm");
    expect(results(s)).toEqual([]);
    // AGY drops the answer it was giving and takes both queued messages as one input. It runs no Stop for the first.
    writeFileSync(file, row("first", 0) + row("B\nC", 1));
    live([]);
    live([]);
    expect(results(s)).toMatchObject([
      {
        [wireNames.userMessageUuid]: first,
        [wireNames.isError]: true,
        [desktopKeys.stopReason]: "cancelled",
      },
    ]);
    expect(results(s).every(isStoppedResult)).toBe(true);
    expect(started(s)).toEqual([first, second, third]);
    // The cut-off answer ends before Desktop hears the next messages started.
    expect(s.frames.findIndex((f) => f.type === "result")).toBeLessThan(
      s.frames.findIndex((f) => f.command_uuid === second),
    );
    writeFileSync(file, row("first", 0) + row("B\nC", 1) + said("both done", 2));
    s.show(panel);
    expect(results(s)).toHaveLength(1);
    expect(over(s)).toEqual([first, second]);
    ended(s);
    ended(s);
    expect(results(s)).toHaveLength(2);
    expect(over(s)).toEqual([first, second, third]);
    expect(results(s)[1]).toMatchObject({
      [wireNames.userMessageUuid]: third,
      [wireNames.isError]: false,
      result: "both done",
    });
  } finally {
    await s.close();
  }
});

test("an answer AGY finished is not called cut off, and the two messages it then sends as one get their reply once", async () => {
  const s = scene();
  try {
    const { file, live, ids } = held(s);
    const [first, , third] = ids;
    const done = row("first", 0) + said("one", 1);
    writeFileSync(file, done);
    live(["B", "C"]);
    ended(s);
    expect(results(s)).toMatchObject([{ [wireNames.userMessageUuid]: first, result: "one" }]);
    writeFileSync(file, done + row("B\nC", 2));
    live([]);
    expect(results(s)).toHaveLength(1);
    writeFileSync(file, done + row("B\nC", 2) + said("two", LAST_STEP));
    ended(s);
    ended(s);
    expect(results(s)).toHaveLength(2);
    expect(results(s)[1]).toMatchObject({ [wireNames.userMessageUuid]: third, result: "two" });
  } finally {
    await s.close();
  }
});

test("an answer AGY finished before it took what was sent now ends whole, with no Stop of AGY's to say so", async () => {
  const s = scene();
  try {
    const { file, live, ids } = held(s);
    const [first, second, third] = ids;
    const done = row("first", 0) + said("one", 1);
    writeFileSync(file, done);
    live(["B", "C"]);
    expect(results(s)).toEqual([]);
    writeFileSync(file, done + row("B\nC", 2));
    live([]);
    live([]);
    expect(results(s)).toMatchObject([
      { [wireNames.userMessageUuid]: first, [wireNames.isError]: false, result: "one" },
    ]);
    expect(started(s)).toEqual([first, second, third]);
    writeFileSync(file, done + row("B\nC", 2) + said("two", LAST_STEP));
    ended(s);
    expect(results(s)).toHaveLength(2);
    expect(results(s)[1]).toMatchObject({ [wireNames.userMessageUuid]: third, result: "two" });
  } finally {
    await s.close();
  }
});

test("AGY's own command for a shorter history ends well, and any other answer ended that way ends as stopped", async () => {
  for (const [text, isError] of [
    ["/compact", false],
    ["hello", true],
  ] as const) {
    const s = scene();
    try {
      const { file, live } = liveEditor(s);
      const message = user(crypto.randomUUID(), text);
      queue(s, live, [message]);
      writeFileSync(file, row(text, 0));
      live([]);
      ended(s, "TERMINAL_CUSTOM_HOOK");
      ended(s, "TERMINAL_CUSTOM_HOOK");
      expect(results(s)).toHaveLength(1);
      expect(results(s)[0]).toMatchObject({
        [wireNames.userMessageUuid]: message.id,
        [wireNames.isError]: isError,
      });
    } finally {
      await s.close();
    }
  }
});

test("an answer AGY gives while it plans ends with its Stop, whatever AGY wrote around the person's words", async () => {
  const s = scene();
  try {
    const { file, live } = liveEditor(s);
    const message = user(crypto.randomUUID(), "hello");
    queue(s, live, [message]);
    // AGY writes its own rules for planning after the person's words, over many lines.
    const around = ["", "**Rules**", "- one", "<two>"].join("\n");
    const input = row("/plan hello", 0).replace('","step', `${JSON.stringify(around).slice(1, -1)}","step`);
    writeFileSync(file, input + said("planned", 1));
    live([]);
    expect(started(s)).toEqual([message.id]);
    ended(s);
    ended(s);
    expect(results(s)).toHaveLength(1);
    expect(results(s)[0]).toMatchObject({ [wireNames.userMessageUuid]: message.id, result: "planned" });
  } finally {
    await s.close();
  }
});

test("a message asked back that AGY has is answered as kept at once, no key is typed, and AGY reads it", async () => {
  const s = scene();
  const cancel = async (id: string, target: string): Promise<unknown> =>
    await s.control({
      type: "control_request",
      name: "cancel_async_message",
      id,
      payload: { [desktopKeys.messageUuid]: target },
    });
  const answers = (): unknown[] => s.frames.filter((f) => f.type === "control_response");
  try {
    const { file, live, ids } = held(s);
    const [first, second, third] = ids;
    writeFileSync(file, row("first", 0));
    live(["B", "C"]);
    const typed = [...s.writes];
    expect(await cancel("cancel", second)).toBe("local");
    // While something covers AGY's editor the answer is the same, and waits for nothing.
    s.show("overlay");
    expect(await cancel("again", second)).toBe("local");
    expect(answers()).toMatchObject(
      ["cancel", "again"].map((id) => ({
        response: { [wireNames.requestId]: id, response: { cancelled: false } },
      })),
    );
    expect(s.writes).toEqual(typed);
    writeFileSync(file, row("first", 0) + row("B\nC", 1));
    live([]);
    expect(started(s)).toEqual([first, second, third]);
  } finally {
    await s.close();
  }
});

test.each([
  ["B", 1],
  ["B\nC", 2],
  // A no in so many words, which AGY adds behind what it holds.
  ["B\nC\nno, not that", 2],
  ["B\nCD", 1],
])(
  "%j, taken up between two steps of an answer, is started, and the answer stays the first message's",
  async (body, taken) => {
    const s = scene();
    try {
      const { file, live, ids } = held(s);
      const rows = row("first", 0) + works(1) + row(body, 2);
      writeFileSync(file, rows);
      live([]);
      expect([started(s), results(s)]).toEqual([ids.slice(0, 1 + taken), []]);
      expect(over(s)).toEqual(ids.slice(1, 1 + taken));
      writeFileSync(file, rows + said("done", LAST_STEP));
      ended(s);
      ended(s);
      expect(results(s)).toMatchObject([{ [wireNames.userMessageUuid]: ids[0], result: "done" }]);
      expect(over(s)).toEqual([...ids.slice(1, 1 + taken), ids[0]]);
    } finally {
      await s.close();
    }
  },
);

test("a message AGY takes up in a turn nobody asked for is answered by that turn, once", async () => {
  const s = scene();
  try {
    const { file, live, ids } = held(s);
    const answered = row("first", 0) + said("one", 1);
    writeFileSync(file, answered);
    live([]);
    ended(s);
    const news = row("the command ended", 2).replace("USER_INPUT", "SYSTEM_MESSAGE");
    const rows = answered + news + works(LAST_STEP) + row("B\nC", LAST_STEP + 1);
    writeFileSync(file, rows);
    live([]);
    expect(results(s)).toHaveLength(1);
    writeFileSync(file, rows + said("two", LAST_STEP + 2));
    ended(s);
    expect(results(s)).toMatchObject([
      { [wireNames.userMessageUuid]: ids[0], result: "one" },
      { [wireNames.userMessageUuid]: ids[2], result: "two" },
    ]);
    expect(over(s)).toEqual(ids);
  } finally {
    await s.close();
  }
});
