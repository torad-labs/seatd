import { expect, test } from "bun:test";
import { recordField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { desktopKeys } from "../../translators/desktop-keys.policy.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import {
  bar,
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
const ESCAPE = "\x1b";
/** AGY's own key for its editor program, which is this pipe's. */
const EDITOR = "\x07";
const WINDOW = "desktop-2";
// AGY 1.6.7's own words after its cancel key, in the row above its editor.
const NOTICE = "  ⎿  Interrupted · What should Antigravity CLI do instead?";
const TOLD = ["control_response", "command_lifecycle", "result", "user", "control_request"];

/** AGY's screen once stopped: its notice, and in its editor what it had queued, all of it together. */
function stopped(s: OwnershipScene, recalled: string[] = []): void {
  const [head, ...rest] = recalled;
  let rows = [">"];
  let footer = "? for shortcuts   Gemini Helium · low";
  if (head !== undefined) {
    rows = [`> ${head}`, ...rest.map((line) => `  ${line}`)];
    footer = "   Gemini Helium · low";
  }
  s.show(["owner", NOTICE, bar, ...rows, bar, footer].join("\n"));
}
const press = (id: string, flags: JsonRecord = {}) =>
  ({ type: "control_request", name: "interrupt", id, payload: flags }) as const;
/** What Desktop was told from a point on, of requests, messages and turns. */
const told = (s: OwnershipScene, from: number): JsonRecord[] =>
  s.frames.slice(from).filter((f) => TOLD.includes(String(f.type)) && f.state !== "started");
const answer = (id: string, response: JsonRecord): JsonRecord => ({
  type: "control_response",
  response: { [wireNames.requestId]: id, response },
});
/** A turn the person stopped, by the fields Desktop tells it from a failed one: it shows no error for it. */
const cancelledTurn = (id: string): JsonRecord => ({
  ...Object.fromEntries([["terminal_reason", "aborted_streaming"]]),
  errors: ["[ede_diagnostic] interrupted"],
  result: "",
  type: "result",
  [wireNames.userMessageUuid]: id,
  [wireNames.isError]: true,
  [desktopKeys.stopReason]: "cancelled",
});
/** That turn, and the message it answered over with it. */
const over = (id: string): JsonRecord[] => [
  cancelledTurn(id),
  { type: "command_lifecycle", [wireNames.commandUuid]: id, state: "completed" },
];
/** An answer AGY cut off, as its transcript records one. */
const cut = (content: string, index: number): string =>
  `${JSON.stringify({
    type: "PLANNER_RESPONSE",
    status: "CANCELED",
    source: "MODEL",
    content,
    [wireNames.stepIndex]: index,
  })}\n`;

/** A message Desktop sent, named to it once more and then as cancelled: Desktop counts it as its own again. */
const handed = (id: string, text: string): JsonRecord[] => [
  { type: "user", uuid: id, isReplay: true, message: { role: "user", content: [{ type: "text", text }] } },
  { type: "command_lifecycle", [wireNames.commandUuid]: id, state: "cancelled" },
];
/** A window of Desktop attaches itself to the chat, as Desktop does once the chat is open. */
async function window(s: OwnershipScene, name: "ui_attach" | "ui_detach"): Promise<void> {
  const payload = Object.fromEntries([["client_id", WINDOW]]);
  await s.control({ type: "control_request", name, id: name, payload });
}
/** The message AGY answers and two it holds queued behind it. */
async function holding(s: OwnershipScene): Promise<{
  editor: ReturnType<typeof liveEditor>;
  ids: [string, string, string];
}> {
  const editor = liveEditor(s);
  await window(s, "ui_attach");
  const first = user(crypto.randomUUID(), "first");
  const second = user(crypto.randomUUID(), "B", "next");
  const third = user(crypto.randomUUID(), "C", "next");
  queue(s, editor.live, [first, second, third]);
  writeFileSync(editor.file, row("first", 0));
  editor.live(["B", "C"]);
  return { editor, ids: [first.id, second.id, third.id] };
}

test("Stop over AGY's queue types its cancel key, and the queued messages go back into the input box together", async () => {
  const s = scene();
  try {
    const { editor, ids } = await holding(s);
    const { file, live } = editor;
    const [first, second, third] = ids;
    const from = s.frames.length;
    expect(await s.control(press("stop", { [wireNames.cancelQueued]: true }))).toBe("transferring");
    expect(s.writes.at(-1)).toBe(ESCAPE);
    // The key alone is no answer. AGY has said nothing yet.
    live(["B", "C"]);
    expect(told(s, from)).toEqual([]);
    stopped(s, ["B", "C"]);
    // What AGY put in its editor is fetched with AGY's own key, and its editor is left empty.
    expect(s.writes.at(-1)).toBe(EDITOR);
    expect(handOver(s, "B\nC")).toEqual([{ draft: "" }]);
    expect(told(s, from)).toMatchObject([
      answer("stop", {
        interrupted: true,
        cancelled: [second, third],
        [wireNames.stillQueued]: [],
      }),
      ...over(first),
      ...handed(second, "B"),
      ...handed(third, "C"),
      {
        type: "control_request",
        request: { subtype: "ui_prompt_fill", ...Object.fromEntries([["client_id", WINDOW]]), text: " B\nC" },
      },
    ]);
    // AGY draws its notice again, then its cleared editor, and later records the answer it cut off.
    const once = told(s, from);
    const typed = [...s.writes];
    stopped(s, ["B", "C"]);
    stopped(s);
    writeFileSync(file, row("first", 0) + cut("1\n2", 1));
    stopped(s);
    expect(told(s, from)).toEqual(once);
    expect(s.writes).toEqual(typed);
    const journal = s.db
      .query("select operation, data from exchange where data like '%native_notice%'")
      .values();
    expect(journal.map(([operation]) => String(operation)).sort()).toEqual([
      "ack",
      "handedBack",
      "handedBack",
      "terminal",
    ]);
    expect(JSON.stringify(journal)).not.toContain(second);
    // Nothing of the text is journaled, only how long it was.
    expect(s.db.query("select data from exchange where operation='draft'").values()).toEqual([
      [expect.stringContaining('"length":3')],
    ]);
  } finally {
    await s.close();
  }
});

test("with no window to put text into, a Stop still names every queued message back, and the next one is typed", async () => {
  const s = scene();
  try {
    const { file, live } = liveEditor(s);
    const first = user(crypto.randomUUID(), "first");
    const second = user(crypto.randomUUID(), "B", "next");
    await window(s, "ui_attach");
    await window(s, "ui_detach");
    queue(s, live, [first, second]);
    writeFileSync(file, row("first", 0));
    live(["B"]);
    const from = s.frames.length;
    await s.control(press("stop"));
    stopped(s, ["B"]);
    // Typed before AGY's editor is free again, a message waits for that and for nothing else.
    const third = user(crypto.randomUUID(), "D");
    const typed = s.bound.read(encodeDesktop(third));
    expect(s.writes.at(-1)).toBe(EDITOR);
    handOver(s, "B");
    expect(told(s, from).slice(-2)).toMatchObject(handed(second.id, "B"));
    expect(told(s, from).some((f) => f.type === "control_request")).toBe(false);
    stopped(s);
    expect(await typed).toBe("transferring");
    expect(s.writes.at(-1)).toBe(`${paste("D")}\r`);
  } finally {
    await s.close();
  }
});

test("Stop with nothing queued ends the turn AGY was answering, and never opens an empty editor", async () => {
  const s = scene();
  try {
    const { file, live } = liveEditor(s);
    const first = user(crypto.randomUUID(), "first");
    queue(s, live, [first]);
    writeFileSync(file, row("first", 0));
    live([]);
    const from = s.frames.length;
    expect(await s.control(press("stop", { [wireNames.cancelLoopWakeups]: true }))).toBe("transferring");
    // The notice is drawn before the footer. An empty editor under a footer not yet idle is not AGY's whole word.
    s.show(["owner", NOTICE, bar, ">", bar, "esc to cancel    Gemini Helium · low"].join("\n"));
    expect(told(s, from)).toEqual([]);
    stopped(s);
    expect(s.writes.at(-1)).toBe(ESCAPE);
    expect(told(s, from)).toMatchObject([
      answer("stop", {
        interrupted: true,
        cancelled: [],
        [wireNames.stillQueued]: [],
        [wireNames.seatdUnavailable]: ["cancel_loop_wakeups"],
      }),
      ...over(first.id),
    ]);
  } finally {
    await s.close();
  }
});

test("Stop before AGY began an input ends that turn, and a later message is typed without waiting on any Stop", async () => {
  const s = scene();
  try {
    const { file, live } = liveEditor(s);
    const first = user(crypto.randomUUID(), "first");
    queue(s, live, [first]);
    const from = s.frames.length;
    // AGY has recorded nothing of the input yet. Stopped now, it drops it and records nothing.
    expect(await s.control(press("early"))).toBe("transferring");
    stopped(s);
    expect(told(s, from)).toMatchObject([
      answer("early", { interrupted: true, cancelled: [] }),
      ...over(first.id),
    ]);
    const second = user(crypto.randomUUID(), "second");
    expect(s.bound.read(encodeDesktop(second))).toBe("transferring");
    expect(s.writes.at(-1)).toBe(`${paste("second")}\r`);
    live([]);
    writeFileSync(file, row("second", 0));
    live([]);
    // This Stop gets no word from AGY: its screen stays as it was. The next message is typed all the same.
    expect(await s.control(press("silent"))).toBe("transferring");
    live([]);
    const third = user(crypto.randomUUID(), "third", "next");
    expect(s.bound.read(encodeDesktop(third))).toBe("transferring");
    expect(s.writes.at(-1)).toBe(`${paste("third")}\r`);
    expect(s.frames.some((f) => recordField(f, "response")?.[wireNames.requestId] === "silent")).toBe(false);
  } finally {
    await s.close();
  }
});

test("a Stop that came too late is told by AGY's idle editor that it stopped nothing, and hooks never answer it", async () => {
  const s = scene();
  try {
    const { file, live } = liveEditor(s);
    const first = user(crypto.randomUUID(), "first");
    queue(s, live, [first]);
    writeFileSync(file, row("first", 0));
    live([]);
    const from = s.frames.length;
    expect(await s.control(press("late"))).toBe("transferring");
    // AGY finished on its own. Neither of its hooks is its word on a key typed at its terminal.
    writeFileSync(file, row("first", 0) + said("done", 1));
    const ending = { hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL" };
    for (const payload of [{ hookEventName: "PreInvocation" }, ending]) {
      receiveHook(s.wall, {
        payload: { conversationId: "owned", ...payload },
        gone: new Promise<void>(() => undefined),
        answer: (): void => undefined,
      });
    }
    expect(told(s, from).filter((f) => f.type === "control_response")).toEqual([]);
    // Its idle editor shows no notice.
    s.show(panel);
    s.show(panel);
    const after = told(s, from);
    expect(after.filter((f) => f.type === "control_response")).toMatchObject([
      { response: { subtype: "success", [wireNames.requestId]: "late", response: { interrupted: false } } },
    ]);
    expect(after.filter((f) => f.type === "result")).toMatchObject([
      { [wireNames.userMessageUuid]: first.id, [wireNames.isError]: false, result: "done" },
    ]);
    expect(s.writes.at(-1)).toBe(ESCAPE);
  } finally {
    await s.close();
  }
});
