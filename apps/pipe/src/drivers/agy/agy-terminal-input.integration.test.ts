import { expect, test } from "bun:test";
import { driver } from "./_terminal-input.adapter.ts";

const LATER_STEP = 4;
const SEND_NOW = "\x1bm";
const paste = (text: string, key = "\r"): string => `\x1b[200~${text}\x1b[201~${key}`;
const next = (id: string, text = id) =>
  ({ kind: "defer", id, priority: "next", parts: [text], isInput: true }) as const;
const click = (target: string, id = "click") =>
  ({ kind: "queueUpdate", id, target, priority: "now" }) as const;

/** Types each message while AGY answers, and draws the queue AGY then shows for it. */
function queued(transport: ReturnType<typeof driver>, ids: readonly string[]): void {
  const rows: string[] = [];
  for (const id of ids) {
    transport.io.submit(next(id));
    rows.push(id);
    transport.show(rows);
  }
}

test("a message is one write, its paste and its Enter, and nothing AGY draws says it was read", () => {
  using transport = driver();
  const { io, writes, events, show } = transport;
  expect(io.submit(next("A"))).toBe("transferring");
  expect(writes).toEqual([paste("A")]);
  expect(io.writable(next("B"))).toBeInstanceOf(Promise);
  show([], "A");
  expect(io.writable(next("B"))).toBeInstanceOf(Promise);
  show(["A"]);
  expect(io.writable(next("B"))).toBeUndefined();
  show(["A"], "", false);
  show([]);
  expect(events).toEqual([]);
  expect(io.pickup("A", 2)).toEqual(["A"]);
  expect(io.pickup("A", 2)).toEqual([]);
  expect(events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual(["A"]);
  expect(writes).toEqual([paste("A")]);
});

test("send now types AGY's own key once, answers that it sends everything queued, and keeps nothing", () => {
  using transport = driver();
  const { io, writes, events, show } = transport;
  queued(transport, ["A", "B"]);
  expect(io.writable(click("B"))).toBeUndefined();
  expect(io.control(click("B"))).toBe("local");
  expect(writes.at(-1)).toBe(SEND_NOW);
  expect(events).toEqual([
    { kind: "ack", id: "click", facts: { source: "native_key", sends: "all_queued" } },
  ]);
  // Nothing waits on the key. The next message is typed at once, whatever AGY draws or never draws.
  expect(io.writable(next("C"))).toBeUndefined();
  expect(io.submit(next("C"))).toBe("transferring");
  expect(writes.at(-1)).toBe(paste("C"));
  show(["A", "B", "C"]);
  // Only the transcript names what AGY read: one native input for A and B, a later one for C.
  expect(io.pickup("A\nB", 2)).toEqual(["A", "B"]);
  expect(io.pickup("C", LATER_STEP)).toEqual(["C"]);
  expect(events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual(["A", "B", "C"]);
  expect(writes.filter((key) => key === SEND_NOW)).toHaveLength(1);
});

test("a repeated send now types the key again, and one for a message AGY already read types nothing", () => {
  using transport = driver();
  const { io, writes, events } = transport;
  queued(transport, ["A", "B"]);
  expect(io.control(click("A", "first"))).toBe("local");
  expect(io.control(click("A", "again"))).toBe("local");
  expect(writes.filter((key) => key === SEND_NOW)).toHaveLength(2);
  expect(io.pickup("A", 2)).toEqual(["A"]);
  expect(io.control(click("A", "late"))).toBe("unavailable");
  expect(io.control(click("never-sent", "stray"))).toBe("unavailable");
  expect(writes.filter((key) => key === SEND_NOW)).toHaveLength(2);
  expect(io.control(click("B", "rest"))).toBe("local");
  expect(events.filter((e) => e.kind === "ack").map((e) => e.id)).toEqual(["first", "again", "rest"]);
});

test("send now has a key for now only: another priority or a position types nothing", () => {
  using transport = driver();
  const { io, writes, events } = transport;
  queued(transport, ["A", "B"]);
  const typed = writes.length;
  expect(io.control({ ...click("B"), priority: "next" })).toBe("no_transport");
  expect(io.control({ ...click("B"), priority: "later" })).toBe("no_transport");
  expect(io.control({ ...click("B"), before: "A" })).toBe("no_transport");
  expect(writes).toHaveLength(typed);
  expect(events).toEqual([]);
});

test("the key waits for the message being typed and for a free editor, never for a receipt", async () => {
  using transport = driver();
  const { io, writes, show, hide } = transport;
  io.submit(next("A"));
  const typing = io.writable(click("A"));
  expect(typing).toBeInstanceOf(Promise);
  show(["A"]);
  await typing;
  expect(io.writable(click("A"))).toBeUndefined();
  // Something covers the editor, such as a permission prompt. The key is not typed onto it.
  hide();
  const covered = io.writable(click("A"));
  expect(covered).toBeInstanceOf(Promise);
  // AGY put a draft in its editor. The key would send that draft, so it waits for a blank editor.
  show(["A"], "restored");
  await covered;
  expect(io.writable(click("A"))).toBeInstanceOf(Promise);
  show(["A"]);
  expect(io.writable(click("A"))).toBeUndefined();
  expect(writes).toEqual([paste("A")]);
});

test("a delayed or missing receipt never holds a later message or a later send now", () => {
  using transport = driver();
  const { io, writes, events, show } = transport;
  queued(transport, ["A"]);
  expect(io.writable(next("B"))).toBeUndefined();
  io.submit(next("B"));
  show(["A", "B"]);
  expect(io.writable(click("B"))).toBeUndefined();
  expect(io.control(click("B"))).toBe("local");
  expect(io.writable(next("C"))).toBeUndefined();
  expect(io.pickup("B", 2)).toEqual(["B"]);
  expect(io.pickup("A", LATER_STEP)).toEqual(["A"]);
  expect(events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual(["B", "A"]);
  expect(writes).toEqual([paste("A"), paste("B"), SEND_NOW]);
});

for (const [kind, immediate, key] of [
  ["defer", false, "\r"],
  ["steer", false, SEND_NOW],
  ["defer", true, SEND_NOW],
  ["steer", true, "\r"],
] as const) {
  test(`a ${kind} ends in ${JSON.stringify(key)} when AGY's own setting sends immediately=${immediate}`, () => {
    using transport = driver();
    const { io, writes, events } = transport;
    if (kind === "defer") {
      io.submit(next("A"), undefined, immediate);
    } else {
      io.submit({ kind: "steer", id: "A", parts: ["A"] }, undefined, immediate);
    }
    expect(writes).toEqual([paste("A", key)]);
    expect(events).toEqual([]);
    expect(io.pickup("A", LATER_STEP)).toEqual(["A"]);
    expect(io.pickup("A", LATER_STEP)).toEqual([]);
    expect(io.has()).toBe(false);
  });
}
