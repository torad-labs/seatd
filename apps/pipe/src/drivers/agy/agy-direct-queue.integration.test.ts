import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { desktopKeys } from "../../translators/desktop-keys.policy.ts";
import {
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
function ended(s: OwnershipScene, step: number): void {
  receiveHook(s.wall, {
    payload: {
      conversationId: "owned",
      hookEventName: "Stop",
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
      stepIdx: step,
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

test("cancel of a queued message is answered not cancelled, Stop is not typed over AGY's queue, and the message still runs", async () => {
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
    expect(await s.control(cancel)).toBe("local");
    expect(s.frames.at(-1)).toMatchObject({
      response: { [wireNames.requestId]: "cancel", response: { cancelled: false } },
    });
    // AGY's footer offers its queue, so its cancel key would put the message back in the editor.
    expect(await s.control({ type: "control_request", name: "interrupt", id: "held", payload: {} })).toBe(
      "no_transport",
    );
    expect(s.writes).toEqual([`${paste("A")}\r`]);
    writeFileSync(file, row("A", 2));
    live([]);
    expect(s.frames.filter((f) => f.state === "started").map((f) => f.command_uuid)).toEqual([message.id]);
    // With nothing queued the footer offers the cancel key, and Stop is that key.
    expect(await s.control({ type: "control_request", name: "interrupt", id: "stop", payload: {} })).toBe(
      "transferring",
    );
    expect(s.writes.at(-1)).toBe("\x1b");
    expect(s.db.query("select operation from exchange where operation='withdrawal'").values()).toHaveLength(
      1,
    );
  } finally {
    await s.close();
  }
});
