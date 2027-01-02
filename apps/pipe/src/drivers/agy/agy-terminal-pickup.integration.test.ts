import { expect, test } from "bun:test";
import type { Command, Observation } from "../../stream/operation.types.ts";

import { driver } from "./_terminal-input.adapter.ts";

const PICKUP_STEP_4 = 4;
const PICKUP_STEP_5 = 5;
const PICKUP_STEP_3 = 3;
const PICKUP_STEP_9 = 9;
const PICKUP_STEP_8 = 8;

const next = (
  id: string,
): {
  readonly kind: "defer";
  readonly id: string;
  readonly priority: "next";
  readonly parts: readonly [string];
  readonly isInput: true;
} => ({ kind: "defer", id, priority: "next", parts: [id], isInput: true }) as const;
const promote = { kind: "queueUpdate", id: "click", priority: "now", target: "A" } as const;
test("busy keyboard, overlay and missing hint retain the original action and never decide for AGY", async () => {
  using transport = driver();
  const { io, writes, events, hide, show } = transport;
  io.submit(next("A"));
  const held = io.writable(promote);
  expect(held).toBeInstanceOf(Promise);
  show([], "A");
  show(["A"]);
  await held;
  hide();
  expect(io.control(promote)).toBe("requested");
  show(["foreign"]);
  expect(writes).not.toContain("\x1bm");
  expect(events.map((e) => e.kind)).toEqual(["pendingRows", "pendingInput"]);
  show(["A"], "", false);
  hide();
  show(["A"]);
  expect(writes.filter((k) => k === "\x1bm")).toHaveLength(1);
  expect(io.writable(next("C"))).toBeInstanceOf(Promise);
  show(["A"], "", false);
  expect(io.writable(next("C"))).toBeInstanceOf(Promise);
  show([]);
  expect(events.some((e) => e.kind === "nativePromotion" || e.kind === "pickup")).toBe(false);
  expect(io.pickup("A", 2)).toEqual(["A"]);
  expect(io.writable(next("C"))).toBeUndefined();
  io.submit(next("C"));
  show([], "C");
  show(["C"]);
  expect(io.pickup("C", PICKUP_STEP_5)).not.toEqual([]);
  expect(events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual(["A", "C"]);
  expect(events.filter((e) => e.kind === "ack")).toEqual([
    { kind: "ack", id: "click", facts: { outcome: "applied", source: "native_terminal" } },
  ]);
});
for (const issued of [true, false]) {
  test(`actual owner pickup racing a press, gesture issued=${issued}`, () => {
    using transport = driver();
    const { io, writes, events, hide, show } = transport;
    io.submit(next("A"));
    show([], "A");
    show(["A"]);
    if (!issued) {
      hide();
    }
    io.control(promote);
    expect(io.pickup("A", PICKUP_STEP_3)).not.toEqual([]);
    if (issued) {
      io.fail();
    }
    show(["A"]);
    show([]);
    expect(writes.filter((k) => k === "\x1bm")).toHaveLength(Number(issued));
    const replies = events.filter((e) => e.id === "click" && (e.kind === "unavailable" || e.kind === "ack"));
    expect(replies).toHaveLength(1);
    let selectedOutcome: Observation;
    if (issued) {
      selectedOutcome = { kind: "unavailable", id: "click", reason: "uncertain" };
    } else {
      selectedOutcome = {
        kind: "ack",
        id: "click",
        facts: { outcome: "too_late", source: "native_terminal" },
      };
    }
    expect(replies[0]).toMatchObject(selectedOutcome);
  });
}
test("native five-row action never synthesizes five transcript records", () => {
  using transport = driver();
  const { io, writes, events, show } = transport;
  const ids = ["A", "B", "D", "E", "F"];
  const current: string[] = [];
  for (const id of ids) {
    io.submit(next(id));
    show(current, id);
    current.push(id);
    show(current);
  }
  expect(io.control({ kind: "withdraw", id: "one", target: "A" })).toBe("scope_mismatch");
  io.control(promote);
  show(ids, "", false);
  expect(io.pickup(ids.join("\n"), PICKUP_STEP_4)).toEqual(ids);
  show([]);
  expect(events.filter((e) => e.kind === "ack")).toHaveLength(1);
  expect(writes.filter((x) => x === "\r")).toHaveLength(PICKUP_STEP_5);
  expect(events.filter((e) => e.kind === "inputReceipt")).toHaveLength(1);
  expect(events.filter((e) => e.kind === "pickup").map((x) => x.id)).toEqual(ids);
});
test("unobserved gesture on completion remains unknown, later input is correlated without replay", () => {
  using transport = driver();
  const { io, events, show, writes } = transport;
  io.submit(next("A"));
  show([], "A");
  show(["A"]);
  io.control(promote);
  io.ownerFinished();
  expect(events.slice(-2)).toEqual([
    { kind: "unavailable", id: "click", reason: "uncertain" },
    { kind: "unresolvedInput", id: "A" },
  ]);
  expect(io.pickup("A", PICKUP_STEP_9)).not.toEqual([]);
  expect(io.pickup("A", PICKUP_STEP_9)).toEqual([]);
  expect(writes.filter((k) => k === "\x1bm")).toHaveLength(1);
  expect(events.some((e) => e.kind === "ack")).toBe(false);
});
test("unchanged rows with or without a decoration never signal promotion, removal is not pickup", () => {
  using transport = driver();
  const { io, events, show, writes, hide } = transport;
  io.submit(next("A"));
  show([], "A");
  show(["A"]);
  io.submit(next("B"));
  show(["A"], "B");
  show(["A", "B"]);
  show(["A", "B"], "", false);
  expect(io.control(promote)).toBe("requested");
  expect(writes.at(-1)).toBe("\x1bm");
  show(["A", "B"]);
  hide();
  show(["A", "B"], "", false);
  show([], "draft");
  show(["B"]);
  show([]);
  expect(events.filter((e) => e.kind === "pendingRows").map((e) => e.members)).toEqual([
    ["A"],
    ["A", "B"],
    ["B"],
    [],
  ]);
  expect(events.filter((e) => ["nativePromotion", "pickup", "ack"].includes(e.kind))).toEqual([]);
  io.fail();
  expect(events.some((e) => e.kind === "ack")).toBe(false);
});
test("a real receipt without a click resolves only that occurrence of repeated content", () => {
  using transport = driver();
  const { io, events, show, writes } = transport;
  for (const [i, id] of ["one", "two"].entries()) {
    io.submit({ ...next(id), parts: ["same"] });
    let selectedBefore: string[];
    if (i) {
      selectedBefore = ["same"];
    } else {
      selectedBefore = [];
    }
    show(selectedBefore, "same");
    let selectedAfter: string[];
    if (i) {
      selectedAfter = ["same", "same"];
    } else {
      selectedAfter = ["same"];
    }
    show(selectedAfter);
  }
  expect(io.pickup("same", 2)).toEqual(["one"]);
  show(["same"]);
  expect(io.has("one")).toBe(false);
  expect(io.has("two")).toBe(true);
  expect(io.pickup("same", PICKUP_STEP_5)).toEqual(["two"]);
  expect(events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual(["one", "two"]);
  expect(writes.filter((s) => s === "\r")).toHaveLength(2);
  expect(writes).not.toContain("\x1bm");
});
test("a delayed earlier receipt cannot postpone a later Send Now or include a subsequent write", async () => {
  using transport = driver();
  const { io, events, show, writes, hide } = transport;
  io.submit(next("A"));
  show([], "A");
  show(["A"]);
  io.submit(next("B"));
  show(["A"], "B");
  show(["A", "B"]);
  const remaining = { ...promote, target: "B" };
  expect(io.control({ kind: "withdraw", id: "cancel", target: "B" })).toBe("scope_mismatch");
  hide();
  expect(io.writable(remaining)).toBeUndefined();
  expect(io.control(remaining)).toBe("requested");
  show(["B"]);
  const later = io.writable(next("C"));
  expect(later).toBeInstanceOf(Promise);
  show([]);
  await later;
  expect(io.writable(next("C"))).toBeUndefined();
  io.submit(next("C"));
  show([], "C");
  show(["C"]);
  expect(io.pickup("A", PICKUP_STEP_3)).not.toEqual([]);
  io.pickup("B", PICKUP_STEP_5);
  expect(events.filter((e) => e.kind === "pickup").map((x) => x.id)).toEqual(["A", "B"]);
  expect(writes.filter((k) => k === "\x1bm")).toHaveLength(1);
  expect(writes).not.toContain("\x1b[A");
});
test("a valid recall allows the same body at a fresh address, not the recalled address", () => {
  using transport = driver();
  const { io, show, events } = transport;
  io.submit(next("A"));
  show([], "A");
  show(["A"]);
  io.control({ kind: "withdraw", id: "withdraw", target: "A" });
  show([], "A");
  show([]);
  io.submit({ ...next("new"), parts: ["A"] });
  show([], "A");
  show(["A"]);
  expect(io.control({ kind: "withdraw", id: "old", target: "A" })).toBe("unavailable");
  io.pickup("A", PICKUP_STEP_8);
  expect(events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual(["new"]);
});

test("directed next is one multiline paste, physical receipt releases its address, never part of a click", async () => {
  using transport = driver();
  const { io, writes, events, show } = transport;
  const text = "<peer>\nA\n</peer>";
  const cmd = {
    kind: "defer",
    origin: "peer",
    priority: "next",
    id: "peer",
    parts: [text],
    isInput: true,
  } as const;
  expect(io.submit(cmd)).toBe("transferring");
  expect(writes).toEqual([`\x1b[200~${text}\x1b[201~\r`]);
  expect(io.control({ kind: "queueUpdate", id: "button", target: "peer", priority: "now" })).toBe(
    "scope_mismatch",
  );
  expect(io.pickup("A", 1)).toEqual([]);
  expect(events.filter((e) => e.kind === "pickup")).toHaveLength(0);
  const nextWrite = io.writable({ ...cmd, id: "next" });
  expect(nextWrite).toBeDefined();
  expect(io.pickup(text, 2)).not.toEqual([]);
  await nextWrite;

  show([]);
  expect(events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual(["peer"]);
  expect(io.pickup(text, PICKUP_STEP_3)).toEqual([]);
  expect(io.submit({ ...cmd, parts: ["bad\x1b"] })).toBe("scope_mismatch");
});

test("owner's send-immediately mapping reverses fresh submission keys and leaves pickup to the transcript", () => {
  for (const deferred of [true, false]) {
    using transport = driver();
    const { io, writes, show, events } = transport;
    let cmd: Command;
    if (deferred) {
      cmd = next("A");
    } else {
      cmd = { kind: "steer" as const, id: "A", parts: ["A"] };
    }
    io.submit(cmd, undefined, true);
    show([], "A");
    let selectedExpected: "\u001Bm" | "\r";
    if (deferred) {
      selectedExpected = "\x1bm";
    } else {
      selectedExpected = "\r";
    }
    expect(writes.at(-1)).toBe(selectedExpected);
    expect(events.some((e) => e.kind === "pickup")).toBe(false);
    expect(io.pickup("A", PICKUP_STEP_4)).not.toEqual([]);
    expect(io.pickup("A", PICKUP_STEP_4)).toEqual([]);
    expect(io.has()).toBe(false);
  }
});
