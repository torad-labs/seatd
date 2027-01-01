import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { session, uuid } from "../../translators/_desktop-samples.ts";
import type { Trace } from "../../translators/_desktop-steering.ts";
import { clickTrace } from "../../translators/_desktop-steering.ts";
import type { Call, DesktopInput } from "../../translators/desktop-wire.policy.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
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

const { join, mkdirSync, writeFileSync }: typeof fixture = fixture;

const KEY_INTERVAL = 400;
const PAIR_STEP = 4;
const LATE_STEP = 6;

const UNSENT_ID = 9;

function group(): { trace: Trace; first: DesktopInput; second: DesktopInput; click: Call } {
  const trace = clickTrace({
    mode: "deferred",
    capability: true,
    equal: true,
    accepted: false,
    removable: false,
    late: false,
  });
  const [first, second, click] = trace.sent;
  if (!(first && second) || click?.type !== "control_request") {
    throw new Error("missing Desktop group");
  }
  return { trace, first, second, click };
}
test("the standard binding keeps identical UUID-addressed inputs distinct through AGY's send-now key and a late arrival", async () => {
  const s = scene();
  try {
    const { trace, first, second, click } = group();
    expect(trace.pressed).toBe(second.id);
    expect(first.id).not.toBe(second.id);
    const { file, live } = liveEditor(s);
    expect(queue(s, live, [first, second])).toEqual(["transferring", "transferring"]);
    // What AGY holds queued is AGY's to say. Desktop hears of a message when AGY reads it.
    expect(s.frames.some((f) => f.type === "command_lifecycle")).toBe(false);
    expect(s.bound.read(encodeDesktop(click))).toBe("local");
    expect(s.writes).toEqual([`${paste("A")}\r`, `${paste("A")}\r`, "\x1bm"]);
    // The key is answered as typed, at once, and it says what AGY's key does. Nothing waits on it.
    expect(s.frames.filter((f) => f.type === "control_response")).toMatchObject([
      {
        response: {
          [wireNames.requestId]: click.id,
          response: { source: "native_key", sends: "all_queued" },
        },
      },
    ]);
    expect(s.bound.read(encodeDesktop(user(trace.arrival.id, "C", "next")))).toBe("transferring");
    live(["A", "A", "C"]);
    expect(s.frames.some((f) => f.state === "started")).toBe(false);
    // One USER_INPUT is one receipt even when it accounts for two separately typed messages and two UUIDs.
    const firstReceipt = row("A\nA", PAIR_STEP);
    writeFileSync(file, firstReceipt);
    live(["C"]);
    expect(s.frames.filter((f) => f.state === "started").map((f) => f.command_uuid)).toEqual([
      first.id,
      second.id,
    ]);
    // AGY answered the pair before it took C: an input straight after another says an answer was cut off.
    writeFileSync(file, firstReceipt + said("both", PAIR_STEP + 1) + row("C", LATE_STEP));
    live([]);
    live([]);
    expect(s.frames.filter((f) => f.state === "started").map((f) => f.command_uuid)).toEqual([
      first.id,
      second.id,
      trace.arrival.id,
    ]);
    expect(s.db.query("select operation from exchange where operation='inputReceipt'").values()).toHaveLength(
      2,
    );
    expect(s.db.query("select operation from exchange where operation='interrupt'").values()).toEqual([]);
    expect(s.writes.filter((key) => key === "\x1bm")).toHaveLength(1);
    expect(s.frames.some((f) => f.type === "result")).toBe(false);
  } finally {
    await s.close();
  }
});
test("pending handoff is already journaled, controls stay live, disconnect retires it exactly once", async () => {
  const s = scene();
  try {
    s.show("overlay");
    const parked = s.bound.read(
      encodeDesktop({ type: "user", id: uuid(UNSENT_ID), session, content: "never typed" }),
    );
    expect(parked).toBeInstanceOf(Promise);
    expect(s.db.query("select operation, phase from exchange").values()).toEqual([["submit", "attempt"]]);
    expect(
      s.control({
        type: "control_request",
        name: "set_message_waiting",
        id: "wait",
        payload: { waiting: true },
      }),
    ).toBe("local");
    expect(s.frames.at(-1)).toMatchObject({
      response: {
        [wireNames.requestId]: "wait",
        response: { [wireNames.noticeOnly]: true, [wireNames.seatdSource]: "seatd" },
      },
    });
    s.wall.finish();
    await s.bound.close();
    expect(await parked).toBe("unavailable");
    expect(s.writes).toEqual([]);
    expect(s.frames.filter((f) => f.type === "result")).toMatchObject([
      { [wireNames.userMessageUuid]: uuid(UNSENT_ID), result: expect.stringContaining("handoff_closed") },
    ]);
    expect(s.db.query("select phase from exchange where operation=?").values("submit")).toEqual([
      ["attempt"],
      ["failure"],
    ]);
  } finally {
    await s.close();
  }
});

function native(s: OwnershipScene, conversationId: string, payload: JsonRecord): void {
  receiveHook(s.wall, {
    payload: { conversationId, ...payload },
    gone: new Promise<void>(() => undefined),
    answer: () => undefined,
  });
}

function hookFiles(s: OwnershipScene): { owner: string; path: string } {
  const owner = crypto.randomUUID();
  const dir = join(s.dir, "brain", owner, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "transcript_full.jsonl");
  writeFileSync(path, "");
  let now = 0;
  Object.assign(s.wall, { listener: { close: (): void => undefined } });
  Object.assign(s.wall.keyboard, {
    clock: () => {
      now += KEY_INTERVAL;
      return now;
    },
  });
  return { owner, path };
}
for (const early of [false, true]) {
  test(`native receipts and Stop route independently of PreInvocation timing, stop first=${early}`, async () => {
    const s = scene();
    try {
      const { owner, path } = hookFiles(s);
      const first = crypto.randomUUID();
      const second = crypto.randomUUID();
      const invoke = { hookEventName: "PreInvocation" };
      const stop = { hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL" };
      expect(s.bound.read(encodeDesktop(user(first, "first")))).toBe("transferring");
      native(s, owner, invoke);
      const a = row("first", 1);
      writeFileSync(path, a);
      s.show(panel);
      native(s, owner, { ...stop, continuationActive: true });
      expect(s.frames.some((f) => f.type === "result")).toBe(false);
      native(s, owner, { ...stop, error: "provider failure", stepIdx: 2 });
      expect(s.frames.filter((f) => f.type === "result")).toMatchObject([
        { [wireNames.userMessageUuid]: first, [wireNames.isError]: true },
      ]);
      expect(s.bound.read(encodeDesktop(user(second, "second")))).toBe("transferring");
      native(s, owner, invoke);
      native(s, owner, { ...stop, error: "late", stepIdx: 2 });
      const both = a + row("second", PAIR_STEP);
      writeFileSync(path, both);
      s.show(panel);
      const reply = JSON.stringify({
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        [wireNames.stepIndex]: LATE_STEP,
        content: "final",
      });
      if (early) {
        native(s, owner, { ...stop, stepIdx: LATE_STEP });
      } else {
        writeFileSync(path, `${both}${reply}\n`);
        s.show(panel);
      }
      expect(s.frames.filter((f) => f.type === "result")).toHaveLength(1);
      if (early) {
        writeFileSync(path, `${both}${reply}\n`);
        s.show(panel);
      } else {
        native(s, owner, { ...stop, stepIdx: LATE_STEP });
      }
      native(s, owner, { ...stop, stepIdx: LATE_STEP });
      expect(s.frames.filter((f) => f.type === "result")).toMatchObject([
        { [wireNames.userMessageUuid]: first, [wireNames.isError]: true },
        { [wireNames.userMessageUuid]: second, [wireNames.isError]: false, result: "final" },
      ]);
      expect(s.frames.filter((f) => f.native_conversation_id)).toMatchObject([
        { [wireNames.nativeConversationId]: owner, [wireNames.sessionId]: owner, subtype: "init" },
      ]);
      expect(s.writes).toEqual([`${paste("first")}\r`, `${paste("second")}\r`]);
      expect(JSON.stringify(s.db.query("select data from exchange").all())).not.toContain(owner);
    } finally {
      await s.close();
    }
  });
}
test("one transcript read preserves A and B+C as distinct equal-body receipts before D", async () => {
  const s = scene();
  try {
    const { file, live } = liveEditor(s);
    const inputs = Array.from("ABC", () => user(crypto.randomUUID(), "A", "next"));
    expect(queue(s, live, inputs)).toEqual(["transferring", "transferring", "transferring"]);
    const rows = row("A", 2) + row("A\nA", PAIR_STEP);
    writeFileSync(file, rows);
    live([]);
    const late = user(uuid(LATE_STEP), "D", "next");
    expect(await s.bound.read(encodeDesktop(late))).toBe("transferring");
    live([], "D");
    live(["D"]);
    writeFileSync(file, rows + row("D", LATE_STEP));
    live([]);
    live([]);
    expect(s.frames.filter((f) => f.state === "started").map((f) => f.command_uuid)).toEqual(
      [...inputs, late].map((x) => x.id),
    );
    expect(
      s.db
        .query(
          "select json_extract(data,'$.step'),json_extract(data,'$.ordinal'),json_extract(data,'$.count') from exchange where operation='pickup' order by seq",
        )
        .values(),
    ).toEqual([
      [2, 0, 1],
      [PAIR_STEP, 0, 2],
      [PAIR_STEP, 1, 2],
      [LATE_STEP, 0, 1],
    ]);
    expect(
      s.db
        .query(
          "select json_extract(data,'$.step'),json_array_length(data,'$.members') from exchange where operation='inputReceipt' order by seq",
        )
        .values(),
    ).toEqual([
      [2, 1],
      [PAIR_STEP, 2],
      [LATE_STEP, 1],
    ]);
  } finally {
    await s.close();
  }
});

for (const [reason, content] of Object.entries({
  incomplete: row("A", 2),
  extra: row("A", 2) + row("A\nA", PAIR_STEP) + row("A", LATE_STEP),
  replay: row("old", 2) + row("A", 2) + row("A\nA", PAIR_STEP),
  truncated: row(["A", "</USER_REQUEST>", "other"].join("\n"), 2) + row("A\nA", PAIR_STEP),
  duplicate: row("A", 2) + row("A\nA", 2),
  reversed: row("A", PAIR_STEP) + row("A\nA", 2),
  gap: row("A", 1) + row("different", 2) + row("A\nA", PAIR_STEP),
  malformed: row("A", 1) + row("different", 2).replace("DONE", "PENDING") + row("A\nA", PAIR_STEP),
  reordered: row("A", 2) + row("B\nA", PAIR_STEP),
})) {
  test(`ambiguous equal bodies cannot take addresses from a ${reason} read`, async () => {
    const s = scene();
    try {
      const { file, live } = liveEditor(s);
      const inputs = Array.from("ABC", () => user(crypto.randomUUID(), "A", "next"));
      expect(queue(s, live, inputs)).toEqual(["transferring", "transferring", "transferring"]);
      if (reason === "replay") {
        writeFileSync(file, row("old", 2));
        live(["A", "A", "A"]);
      }
      writeFileSync(file, content);
      live([]);
      live([]);
      expect(s.frames.filter((f) => f.state === "started")).toEqual([]);
      expect(s.db.query("select operation from exchange where operation='inputReceipt'").values()).toEqual(
        [],
      );
    } finally {
      await s.close();
    }
  });
}
