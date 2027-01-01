import { expect, test } from "bun:test";
import { driver } from "./_terminal-input.adapter.ts";

const LATER_STEP = 4;
const LAST_STEP = 6;
const SEND_NOW = "\x1bm";
const paste = (text: string): string => `\x1b[200~${text}\x1b[201~\r`;
const next = (id: string, text = id) =>
  ({ kind: "defer", id, priority: "next", parts: [text], isInput: true }) as const;

test("a native input names the messages it covers whole: never a part, a wrong order or a folded preview", () => {
  using transport = driver();
  const { io, show, events } = transport;
  const text = "First paragraph\n\n最後";
  io.submit(next("A", text));
  show(["First paragraph…"]);
  io.submit(next("B"));
  show(["First paragraph…", "B"]);
  expect(io.pickup("First paragraph", 1)).toEqual([]);
  expect(io.pickup(`B\n${text}`, 1)).toEqual([]);
  expect(io.pickup(`${text}\nB\nC`, 1)).toEqual([]);
  expect(events).toEqual([]);
  expect(io.pickup(`${text}\nB`, 2)).toEqual(["A", "B"]);
  expect(io.pickup(`${text}\nB`, 2)).toEqual([]);
  expect(events.filter((e) => e.kind === "inputReceipt")).toEqual([
    { kind: "inputReceipt", id: "A", step: 2, members: ["A", "B"] },
  ]);
  expect(events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual(["A", "B"]);
  expect(io.writable(next("C"))).toBeUndefined();
});

test("a native input for the first of two leaves only the other, and a missing receipt hides neither", () => {
  using transport = driver();
  const { io, show, events } = transport;
  io.submit(next("A"));
  show(["A"]);
  io.submit(next("B"));
  show(["A", "B"]);
  expect(io.pickup("B\nA", 1)).toEqual([]);
  expect(io.pickup("B", 2)).toEqual(["B"]);
  expect(io.has("A")).toBe(true);
  expect(io.has("B")).toBe(false);
  expect(io.pickup("A", LATER_STEP)).toEqual(["A"]);
  expect(events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual(["B", "A"]);
});

test("of two messages with the same words AGY read the one typed first, and an input of both is both", () => {
  using transport = driver();
  const { io, show, events, writes } = transport;
  io.submit(next("one", "same"));
  show(["same"]);
  io.submit(next("two", "same"));
  show(["same", "same"]);
  expect(io.pickup("same", 2)).toEqual(["one"]);
  expect(io.has("two")).toBe(true);
  io.submit(next("three", "same"));
  show(["same", "same"]);
  expect(io.pickup("same\nsame", LATER_STEP)).toEqual(["two", "three"]);
  // Said once more, it is nobody's.
  expect(io.pickup("same", LAST_STEP)).toEqual([]);
  expect(events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual(["one", "two", "three"]);
  expect(io.has()).toBe(false);
  expect(writes).toEqual([paste("same"), paste("same"), paste("same")]);
});

test("five queued messages sent by one key are one native input and five pickups, never five inputs", () => {
  using transport = driver();
  const { io, writes, events, show } = transport;
  const ids = ["A", "B", "D", "E", "F"];
  const rows: string[] = [];
  for (const id of ids) {
    io.submit(next(id));
    rows.push(id);
    show(rows);
  }
  expect(io.control({ kind: "queueUpdate", id: "click", target: "A", priority: "now" })).toBe("local");
  show(ids, "", false);
  expect(events.some((e) => e.kind === "pickup")).toBe(false);
  expect(io.pickup(ids.join("\n"), LATER_STEP)).toEqual(ids);
  show([]);
  expect(events.filter((e) => e.kind === "inputReceipt")).toHaveLength(1);
  expect(events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual(ids);
  expect(events.filter((e) => e.kind === "ack")).toHaveLength(1);
  expect(writes).toEqual([...ids.map(paste), SEND_NOW]);
});

test("a peer's envelope is one paste, and only its whole text in the transcript releases its address", async () => {
  using transport = driver();
  const { io, writes, events, show } = transport;
  const text = "<peer>\nA\n</peer>";
  const envelope = {
    kind: "defer",
    origin: "peer",
    priority: "next",
    id: "peer",
    parts: [text],
    isInput: true,
  } as const;
  expect(io.submit(envelope)).toBe("transferring");
  expect(writes).toEqual([paste(text)]);
  expect(io.pickup("A", 1)).toEqual([]);
  expect(events.some((e) => e.kind === "pickup")).toBe(false);
  const nextWrite = io.writable({ ...envelope, id: "next" });
  expect(nextWrite).toBeInstanceOf(Promise);
  expect(io.pickup(text, 2)).toEqual(["peer"]);
  await nextWrite;
  show([]);
  expect(events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual(["peer"]);
  expect(io.pickup(text, LATER_STEP)).toEqual([]);
  expect(io.submit({ ...envelope, parts: ["bad\x1b"] })).toBe("scope_mismatch");
});

test("a closed terminal reports once each message it typed that AGY never read", () => {
  using transport = driver();
  const { io, events, show } = transport;
  io.submit(next("A"));
  show(["A"]);
  expect(io.pickup("A", 2)).toEqual(["A"]);
  io.submit(next("B"));
  show(["B"]);
  io.submit(next("C"));
  io.fail();
  io.fail();
  expect(events.filter((e) => e.kind === "lost").map((e) => e.id)).toEqual(["B", "C"]);
  expect(io.has()).toBe(false);
  expect(io.pickup("B", LAST_STEP)).toEqual([]);
  expect(io.writable(next("D"))).toBeUndefined();
});
