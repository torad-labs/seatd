import { expect, test } from "bun:test";
import { recordField } from "../../acp/acp-json.policy.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { a, b, opener } from "../../translators/_desktop-samples.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import {
  cancel,
  type Exchange,
  exchange,
  FOURTH,
  flush,
  input,
  lifecycle,
  planner,
  promote,
  queue,
  responses,
  stop,
  submit,
  THIRD,
} from "./_owner-exchanges.adapter.ts";
import { paste } from "./_ownership-scene.adapter.ts";
import { panel } from "./_terminal-input.adapter.ts";

test("[ELI-03] a group with no unique answer address leaves an explicit outcome for both inputs", () =>
  exchange((s) => {
    queue(s, a, "A");
    queue(s, b, "B", ["A"]);
    s.append(input(1, "A\nB"), planner(2, "group reply"));
    s.show(panel([]));
    expect(lifecycle(s, "started")).toEqual([a, b]);
    expect(s.hook({ ...stop, stepIdx: 2 })).toEqual([{ decision: "" }]);
    const addresses = s.frames.flatMap((frame) => {
      if (frame.type === "result" && frame[wireNames.isError] === true) {
        return [frame[wireNames.userMessageUuid]];
      }
      if (frame.subtype === "notification" && frame[wireNames.commandUuid] !== undefined) {
        return [frame[wireNames.commandUuid]];
      }
      return [];
    });
    expect(s.frames.filter((f) => f.type === "result" && f[wireNames.isError] === false)).toEqual([]);
    expect(addresses).toEqual([a, b]);
  }));

for (const { text, started } of [
  { text: "A", started: [opener, a] },
  { text: "A\nB", started: [opener, a, b] },
]) {
  test(`[ELI-03] a tool continuation belongs to P after steering ${started.length - 1} input(s)`, () =>
    exchange(async (s) => {
      submit(s, opener, "P");
      s.append(input(1, "P"), planner(2, "checking", [{ name: "read_file", id: "check", args: {} }]));
      queue(s, a, "A");
      if (started.includes(b)) {
        queue(s, b, "B", ["A"]);
      }
      expect(await s.control(promote(a))).toBe("requested");
      expect(s.writes.at(-1)).toBe("\x1bm");
      s.append(input(THIRD, text), planner(FOURTH, "reply P"));
      s.show(panel([]));
      expect(lifecycle(s, "started")).toEqual(started);
      s.hook({ ...stop, stepIdx: FOURTH });
      expect(s.frames.filter((frame) => frame.type === "result")).toMatchObject([
        { [wireNames.userMessageUuid]: opener, result: "reply P", [wireNames.isError]: false },
      ]);
    }));
}

function reviewIds(s: Exchange, prompt: string): string[] {
  return s.frames.flatMap((frame) => {
    const request = recordField(frame, "request");
    if (
      request?.subtype === "hook_callback" &&
      recordField(request, "input")?.prompt === prompt &&
      typeof frame.request_id === "string"
    ) {
      return [frame.request_id];
    }
    return [];
  });
}
async function holdReview(s: Exchange): Promise<void> {
  s.wall.routes.configure({ prompts: ["review"], instructions: "", reviews: [], omitted: [] });
  const before = s.writes.length;
  const dispatch = await s.bound.read(encodeDesktop(user(a, "A")));
  await flush();
  if (dispatch !== "transferring" || reviewIds(s, "A").length !== 1 || s.writes.length !== before) {
    throw new Error("Expected Desktop to hold a single unanswered review for A");
  }
}

test("[ELI-05] Desktop can review and approve B while A's prompt review remains open", () =>
  exchange(async (s) => {
    await holdReview(s);
    await Promise.race([s.bound.read(encodeDesktop(user(b, "B"))), flush()]);
    const callbacks = reviewIds(s, "B");
    expect(callbacks).toHaveLength(1);
    expect(callbacks).not.toEqual(reviewIds(s, "A"));
    expect(await s.reply(String(callbacks[0]), {})).toBe("answered");
    await flush();
    expect(s.writes).toEqual([`${paste("B")}\r`]);
  }));

for (const { action, call, key } of [
  { action: "Cancel", call: cancel(b), key: "\x1b[A" },
  { action: "Send Now", call: promote(b), key: "\x1bm" },
]) {
  test(`[ELI-05] ${action} for queued B still reaches AGY during A's prompt review`, () =>
    exchange(async (s) => {
      queue(s, b, "B");
      await holdReview(s);
      await Promise.race([s.control(call), flush()]);
      expect(s.writes).toEqual([paste("B"), "\r", key]);
    }));
}

// AGY can repaint the old row after the new paste has cleared. Both IDs
// remain outstanding. A single "same" row supplies no UUID or ordinal.
function singleRow(s: Exchange, first: string): void {
  queue(s, a, first);
  const dispatch = s.bound.read(encodeDesktop(user(b, "same", "next")));
  s.show(panel([first], "same"));
  if (dispatch !== "transferring" || !Bun.deepEquals(s.writes, [paste(first), "\r", paste("same"), "\r"])) {
    throw new Error("Expected two independent AGY submissions");
  }
  s.show(panel(["same"]));
}

test("[ELI-06] an unchanged duplicate row cannot authorize recall and resend under B", () =>
  exchange(async (s) => {
    singleRow(s, "same");
    expect(lifecycle(s, "queued")).toEqual([a]);
    const before = s.writes.length;
    await Promise.race([s.control(cancel(b)), flush()]);
    s.show(panel([], "same"));
    s.show(panel([]));
    expect({
      keys: s.writes.slice(before),
      cancelled: responses(s, "cancel").some(
        (response) => recordField(response, "response")?.cancelled === true,
      ),
    }).toEqual({ keys: [], cancelled: false });
  }));

test("[ELI-06] an unchanged duplicate row cannot authorize Send Now under B", () =>
  exchange(async (s) => {
    singleRow(s, "same");
    await Promise.race([s.control(promote(b)), flush()]);
    expect(s.writes).not.toContain("\x1bm");
  }));

test("[ELI-06] a distinct replacement row still permits a witnessed B recall", () =>
  exchange(async (s) => {
    singleRow(s, "different");
    expect(lifecycle(s, "queued")).toEqual([a, b]);
    expect(await s.control(cancel(b))).toBe("requested");
    expect(s.writes.at(-1)).toBe("\x1b[A");
    s.show(panel([], "same"));
    expect(s.writes.at(-1)).toBe("\x15");
    s.show(panel([]));
    expect(responses(s, "cancel")).toMatchObject([{ response: { cancelled: true } }]);
  }));
