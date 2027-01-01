import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { isStoppedResult } from "../../acp/acp-stop-reason.policy.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { desktopKeys } from "../../translators/desktop-keys.policy.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import {
  handOver,
  liveEditor,
  type OwnershipScene,
  panel,
  paste,
  queue,
  row,
  said,
  scene,
} from "./_ownership-scene.adapter.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";

const { writeFileSync }: typeof fixture = fixture;
const LAST_STEP = 3;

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
function ended(s: OwnershipScene, step: number | undefined, terminationReason = "NO_TOOL_CALL"): void {
  receiveHook(s.wall, {
    payload: {
      conversationId: "owned",
      hookEventName: "Stop",
      fullyIdle: true,
      terminationReason,
      ...(step !== undefined && { stepIdx: step }),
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
    s.show(panel);
    expect(results(s)).toHaveLength(2);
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
    ended(s, 1);
    expect(results(s)).toMatchObject([{ [wireNames.userMessageUuid]: first, result: "one" }]);
    writeFileSync(file, done + row("B\nC", 2));
    live([]);
    expect(results(s)).toHaveLength(1);
    writeFileSync(file, done + row("B\nC", 2) + said("two", LAST_STEP));
    ended(s, LAST_STEP);
    ended(s, LAST_STEP);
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
    ended(s, LAST_STEP);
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
      ended(s, 1, "TERMINAL_CUSTOM_HOOK");
      ended(s, 1, "TERMINAL_CUSTOM_HOOK");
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
    ended(s, undefined);
    ended(s, undefined);
    expect(results(s)).toHaveLength(1);
    expect(results(s)[0]).toMatchObject({ [wireNames.userMessageUuid]: message.id, result: "planned" });
  } finally {
    await s.close();
  }
});

test.each(["while AGY's queue is out of its editor", "after the rest was typed back"])(
  "a Stop pressed as one message is taken out of AGY's queue, %s, follows once AGY has the rest again",
  async (when) => {
    const s = scene();
    const press = (): unknown =>
      s.control({ type: "control_request", name: "interrupt", id: "stop", payload: {} });
    try {
      const { file, live, ids } = held(s);
      writeFileSync(file, row("first", 0));
      live(["B", "C"]);
      const payload = { [desktopKeys.messageUuid]: ids[1] };
      await s.control({ type: "control_request", name: "cancel_async_message", id: "cancel", payload });
      const isEarly = when.startsWith("while");
      const early = isEarly && press();
      expect(handOver(s, "B\nC")).toEqual([{ draft: "C" }]);
      live([], "C");
      const stop = early || press();
      // AGY's cancel key would be lost on the draft it is still being given back.
      expect(s.writes.at(-1)).toBe("\r");
      expect(s.frames.filter((f) => JSON.stringify(f).includes('"stop"'))).toEqual([]);
      live(["C"]);
      expect(await stop).toBe("transferring");
      expect(s.writes.at(-1)).toBe("\x1b");
    } finally {
      await s.close();
    }
  },
);

test("cancel of a message AGY read before its queue came back is answered not cancelled, and the message runs", async () => {
  const s = scene();
  try {
    const { file, live } = liveEditor(s);
    const message = user(crypto.randomUUID(), "A", "next");
    expect(queue(s, live, [message])).toEqual(["transferring"]);
    const cancel = {
      type: "control_request",
      name: "cancel_async_message",
      id: "cancel",
      payload: { [desktopKeys.messageUuid]: message.id },
    } as const;
    expect(await s.control(cancel)).toBe("transferring");
    expect(s.writes).toEqual([`${paste("A")}\r`, "\x1b[A\x07"]);
    writeFileSync(file, row("A", 2));
    expect(handOver(s, "")).toEqual([{ draft: "" }]);
    const answers = (): unknown[] => s.frames.filter((f) => f.type === "control_response");
    expect(answers()).toMatchObject([
      { response: { [wireNames.requestId]: "cancel", response: { cancelled: false } } },
    ]);
    live([]);
    // Asked again once AGY has read it, the same answer comes at once, with no key typed.
    expect(await s.control({ ...cancel, id: "again" })).toBe("local");
    expect(answers()).toHaveLength(2);
    expect(s.writes).toHaveLength(2);
    expect(s.frames.filter((f) => f.state === "started").map((f) => f.command_uuid)).toEqual([message.id]);
  } finally {
    await s.close();
  }
});

test("one of three queued messages is taken back, AGY queues the other two again, and a later message is typed after", async () => {
  const s = scene();
  try {
    const { file, live } = liveEditor(s);
    const first = user(crypto.randomUUID(), "first");
    const queued = ["B", "C", "D"].map((text) => user(crypto.randomUUID(), text, "next"));
    queue(s, live, [first, ...queued]);
    writeFileSync(file, row("first", 0));
    live(["B", "C", "D"]);
    const target = queued[1]?.id ?? "";
    const from = s.frames.length;
    const payload = { [desktopKeys.messageUuid]: target };
    await s.control({ type: "control_request", name: "cancel_async_message", id: "cancel", payload });
    const late = s.bound.read(encodeDesktop(user(crypto.randomUUID(), "E", "next")));
    expect(handOver(s, "B\nC\nD")).toEqual([{ draft: "B\nD" }]);
    // Asked a second time, AGY is left with the same text and nobody is told twice.
    expect(handOver(s, "B\nD")).toEqual([{ draft: "B\nD" }]);
    expect(s.frames.slice(from)).toMatchObject([
      { response: { [wireNames.requestId]: "cancel", response: { cancelled: true } } },
      { type: "command_lifecycle", [wireNames.commandUuid]: target, state: "cancelled" },
    ]);
    // No Enter before AGY shows the rest: it would be lost in the program AGY is still waiting for.
    expect(s.writes.at(-1)).toBe("\x1b[A\x07");
    live([], "B");
    expect(s.writes.at(-1)).toBe("\r");
    live(["B", "D"]);
    expect(await late).toBe("transferring");
    expect(s.writes.at(-1)).toBe(`${paste("E")}\r`);
    writeFileSync(file, row("first", 0) + row("B\nD", 1));
    live([]);
    expect(s.frames.filter((f) => f.state === "started").map((f) => f.command_uuid)).toEqual([
      first.id,
      queued[0]?.id,
      queued[2]?.id,
    ]);
  } finally {
    await s.close();
  }
});
