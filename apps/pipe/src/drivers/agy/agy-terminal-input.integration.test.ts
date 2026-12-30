import { expect, test } from "bun:test";
import { required } from "../../stream/operation-value.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { clickTrace } from "../../translators/_desktop-steering.ts";
import { desktopCommand } from "../../translators/desktop-operations.policy.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { driver, panel } from "./_terminal-input.adapter.ts";
import { editor } from "./agy-editor.policy.ts";

const PICKUP_STEP_4 = 4;

const next = (id: string) => ({ kind: "defer", id, priority: "next", parts: [id], isInput: true }) as const;
function deferred(isEqual: boolean): ReturnType<typeof clickTrace> {
  return clickTrace({
    mode: "deferred",
    capability: true,
    equal: isEqual,
    accepted: false,
    removable: false,
    late: false,
  });
}
for (const equal of [true, false]) {
  test(`native keyboard promotion, C after drain and stale press, equal=${equal}`, () => {
    using transport = driver();
    const { io, writes, events, show } = transport;
    const { sent, selected } = deferred(equal);
    const parts: string[] = [];
    for (const f of sent.slice(0, -1)) {
      const op = desktopCommand(encodeDesktop(f));
      if (op.kind !== "defer") {
        throw new Error("missing queued input");
      }
      expect(io.submit(op)).toBe("transferring");
      show(parts, op.parts[0]);
      parts.push(required(op.parts[0]));

      expect(writes.at(-1)).toBe("\r");
      show(parts);
    }
    const op = desktopCommand(encodeDesktop(required(sent.at(-1))));
    if (op.kind !== "queueUpdate") {
      throw new Error("missing queue promotion");
    }
    expect(io.control({ ...op, target: required(selected[1]) })).toBe("scope_mismatch");
    expect(writes).not.toContain("\x1bm");
    expect(io.control(op)).toBe("requested");
    expect(events.some((x) => x.kind === "pickup")).toBe(false);
    show(parts, "", false);
    expect(events.filter((x) => x.kind === "nativePromotion")).toHaveLength(0);
    expect(io.control(op)).toBe("requested");
    expect(io.pickup("changed", 2)).toEqual([]);
    expect(io.pickup(`${parts.join("\n")}\nC`, 2)).toEqual([]);
    expect(io.pickup(parts.join("\n"), 2)).toEqual(selected);
    expect(io.pickup(parts.join("\n"), 2)).toEqual([]);
    show([]);
    expect(io.control(op)).toBe("unavailable");
    expect(events.filter((x) => x.kind === "pickup").map((x) => x.id)).toEqual(selected);
    expect(events.filter((x) => x.kind === "inputReceipt")).toEqual([
      { kind: "inputReceipt", id: required(selected[0]), step: 2, members: selected },
    ]);
    expect(events.filter((x) => x.kind === "ack" && x.facts.outcome === "applied")).toHaveLength(1);
    expect(writes.filter((x) => x === "\x1bm")).toHaveLength(1);
    show([]);
    expect(io.submit({ kind: "defer", id: "C", priority: "next", isInput: true, parts: ["C"] })).toBe(
      "transferring",
    );
    show([], "C");
    show(["C"]);
    expect(
      io.control({ kind: "queueUpdate", id: "stale", target: required(selected[0]), priority: "now" }),
    ).toBe("unavailable");
    expect(io.pickup("C", PICKUP_STEP_4)).not.toEqual([]);
    expect(events.filter((x) => x.kind === "pickup").map((x) => x.id)).toEqual([...selected, "C"]);
    expect(writes.filter((x) => x === "\x1bm")).toHaveLength(1);
    io.fail();
  });
}
test("standalone native recall requires exact restored draft then empty editor", () => {
  using transport = driver();
  const { io, events, writes, show } = transport;
  io.submit({ kind: "defer", id: "alpha", priority: "next", isInput: true, parts: ["hey"] });
  show([], "hey");
  show(["hey"]);
  const withdraw = { kind: "withdraw", id: "op", target: "alpha" } as const;
  expect(io.control({ ...withdraw, task: "other" })).toBe("scope_mismatch");
  expect(io.control({ ...withdraw, target: "other" })).toBe("unavailable");
  expect(io.control(withdraw)).toBe("requested");
  expect(writes.at(-1)).toBe("\x1b[A");
  show([], "foreign");
  expect(writes).not.toContain("\x15");
  show([], "hey");
  expect(writes.at(-1)).toBe("\x15");
  expect(events.some((x) => x.kind === "withdrawal" && x.disposition === "native_recalled")).toBe(false);
  show([]);
  expect(events.filter((x) => x.kind === "withdrawal" && x.disposition === "native_recalled")).toHaveLength(
    1,
  );
  expect(io.pickup("hey", 2)).toEqual([]);
  io.fail();
});
test("missing terminal proof and late pickup cannot become successful withdrawal", () => {
  using transport = driver();
  const { io, events, show, writes } = transport;
  expect(editor(`${panel(["a"])}\nquestion`)).toBeUndefined();
  io.submit({ kind: "defer", id: "one", priority: "next", isInput: true, parts: ["hey"] });
  show([], "hey");
  show(["hey"]);
  show(["different"]);
  expect(io.control({ kind: "withdraw", id: "withdraw", target: "one" })).toBe("requested");
  expect(writes).not.toContain("\x1bm");
  expect(writes).not.toContain("\x1b[A");
  io.pickup("hey", 2);
  expect(events.at(-1)).toMatchObject({ kind: "withdrawal", disposition: "already_read" });
  expect(writes).not.toContain("\x15");
  io.fail();
});
test("a native prefix pickup leaves only the remaining ID eligible, no inference by line count", () => {
  using transport = driver();
  const { io, show, events, writes } = transport;
  for (const [id, previous] of [
    ["A", []],
    ["B", ["A"]],
  ] as const) {
    io.submit({ id, kind: "defer", isInput: true, priority: "next", parts: [id] });
    show([...previous], id);
    show([...previous]);
    expect(events.some((e) => e.kind === "pendingInput" && e.id === id)).toBe(false);
    show([...previous, id]);
  }
  expect(io.pickup("B\nA", 1)).toEqual([]);
  expect(io.pickup("A", 2)).toEqual(["A"]);
  show(["B"]);
  expect(events.filter((e) => e.kind === "pendingInput").map((e) => e.id)).toEqual(["A", "B"]);
  expect(io.control({ kind: "queueUpdate", id: "late", target: "A", priority: "now" })).toBe("unavailable");
  expect(io.control({ kind: "queueUpdate", id: "send", target: "B", priority: "now" })).toBe("requested");
  show(["B"], "", false);
  expect(io.pickup("B", PICKUP_STEP_4)).not.toEqual([]);
  expect(events.filter((e) => e.kind === "pickup").map((x) => x.id)).toEqual(["A", "B"]);
  expect(writes.filter((x) => x === "\x1bm")).toHaveLength(1);
  io.fail();
});

test("a witnessed row never holds new multiline input, and a folded preview proves no receipt", () => {
  using transport = driver();
  const { io, show, writes, events } = transport;
  const text = "next\nparagraph";
  const first = desktopCommand(encodeDesktop(user(crypto.randomUUID(), "first", "next")));
  const later = desktopCommand(encodeDesktop(user(crypto.randomUUID(), text, "next")));
  if (first.kind !== "defer" || later.kind !== "defer") {
    throw new Error("missing inputs");
  }
  io.submit(first);
  show([], "first");
  show(["first"]);
  expect(io.writable(later)).toBeUndefined();
  expect(io.submit(later)).toBe("transferring");
  expect(writes.at(-1)).toBe(`\x1b[200~${text}\x1b[201~\r`);
  show(["first", "preview"]);
  expect(io.writable({ ...first, id: crypto.randomUUID() })).toBeUndefined();
  expect(io.pickup("preview", 1)).toEqual([]);
  expect(io.pickup("first", 2)).not.toEqual([]);
  const action = { kind: "queueUpdate", id: "click", priority: "now", target: later.id } as const;
  expect(io.control(action)).toBe("requested");
  show(["preview"]);
  expect(writes).not.toContain("\x1bm");
  const step = 3;
  expect(io.pickup(text, step)).not.toEqual([]);
  expect(events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual([first.id, later.id]);
  expect(events.find((e) => e.kind === "ack")).toMatchObject({ id: "click", facts: { outcome: "too_late" } });
});

test("folded multiline input and the next message correlate by complete paste spans", () => {
  using transport = driver();
  const { io, show, events } = transport;
  const text = "First paragraph\n\n最後";
  io.submit({ ...next("A"), parts: [text] });
  show(["First paragraph…"]);
  expect(io.writable(next("B"))).toBeUndefined();
  io.submit(next("B"));
  show(["First paragraph…"], "B");
  show(["First paragraph…", "B"]);
  expect(io.pickup("First paragraph", 1)).toEqual([]);
  expect(io.pickup(`${text}\nB`, 2)).toEqual(["A", "B"]);
  expect(events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual(["A", "B"]);
  expect(io.writable(next("C"))).toBeUndefined();
});

test("a missing receipt cannot hide another input's native pickup", () => {
  using transport = driver();
  const { io, show } = transport;
  io.submit(next("A"));
  show([], "A");
  show([]);
  io.submit(next("B"));
  show([], "B");
  show([]);
  expect(io.pickup("B", 2)).toEqual(["B"]);
  expect(io.pickup("A", PICKUP_STEP_4)).toEqual(["A"]);
});
