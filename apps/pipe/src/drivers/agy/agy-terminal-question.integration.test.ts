import { expect, test } from "bun:test";
import { recordField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import {
  answer,
  answering,
  asksFor,
  cards,
  command,
  doneAt,
  line,
  newest,
  runs,
} from "./_agy-question-scene.adapter.ts";
import { asksCommand, asksTool } from "./_agy-question-screens.policy.ts";
import { bar, type OwnershipScene, panel, paste, row } from "./_ownership-scene.adapter.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";

const { writeFileSync }: typeof fixture = fixture;
const ROOT = "owned";
const ENTER = "\r";
const ESCAPE = "\x1b";
const DOWN = ["\x1b[B", "\x1b[I"].join("");
/** How many rows AGY's first no stands under its yes. */
const TO_NO = 3;
const WORDS_STEP = 3;
const NOTICE = "  ⎿  Interrupted · What should Antigravity CLI do instead?";
/** AGY's screen halfway through a drawing: neither its question nor its editor. */
const HALF = ["owner", bar].join("\n");
/** AGY's hook before a call, and what it is answered. */
function before(s: OwnershipScene, at: { step: number; id: string; args: JsonRecord }): JsonRecord[] {
  const answers: JsonRecord[] = [];
  receiveHook(s.wall, {
    payload: {
      conversationId: ROOT,
      hookEventName: "PreToolUse",
      stepIdx: at.step,
      toolCall: { id: at.id, name: "run_command", args: at.args },
    },
    gone: new Promise<void>(() => undefined),
    answer: (value: JsonRecord): void => {
      answers.push(value);
    },
  });
  return answers;
}
const withdrawn = (s: OwnershipScene): unknown[] =>
  s.frames.filter((frame) => frame.type === "control_cancel_request").map((frame) => frame.request_id);
const results = (s: OwnershipScene): JsonRecord[] => s.frames.filter((frame) => frame.type === "result");
const stopped = (s: OwnershipScene): void =>
  s.show(["owner", NOTICE, bar, ">", bar, "? for shortcuts   Gemini Helium · low"].join("\n"));

test("AGY decides what it asks about: its hook is let through, its question is Desktop's, and a yes is its Enter", async () => {
  const { s } = answering(runs("touch a"));
  try {
    expect(before(s, { step: 2, id: "call-a", args: command("touch a") })).toEqual([{ decision: "allow" }]);
    expect(cards(s)).toEqual([]);
    s.show(asksCommand("touch a"));
    s.show(asksCommand("touch a"));
    expect(cards(s)).toMatchObject([
      {
        request: {
          [wireNames.toolName]: "run_command",
          [wireNames.nativeToolUseId]: "call-a",
          input: command("touch a"),
        },
      },
    ]);
    const first = newest(s);
    expect(await answer(s, { behavior: "allow", [wireNames.toolUseId]: "another" })).toBe("expired");
    expect(await answer(s, { behavior: "allow", updatedInput: command("touch a") })).toBe("answered");
    // Drawn once more before AGY took the key, it is the same question, and it has its answer.
    s.show(asksCommand("touch a"));
    expect(await s.reply(first, { behavior: "allow" })).toBe("expired");
    s.show(panel);
    expect(s.writes).toEqual([ENTER]);
    expect([cards(s).length, withdrawn(s)]).toEqual([1, []]);
  } finally {
    await s.close();
  }
});

test("a question AGY took off its screen is taken back from Desktop, and a late yes types nothing", async () => {
  const { s } = answering(runs("touch a"));
  try {
    s.show(asksCommand("touch a"));
    const id = newest(s);
    // Half a drawing says nothing of it.
    s.show("");
    expect(withdrawn(s)).toEqual([]);
    s.show(panel);
    expect(withdrawn(s)).toEqual([id]);
    expect(await s.reply(id, { behavior: "allow" })).toBe("expired");
    // The reply to one question is never the answer to another.
    s.show(asksCommand("touch b"));
    expect(newest(s)).not.toBe(id);
    expect(await s.reply(id, { behavior: "allow" })).toBe("expired");
    expect(s.writes).toEqual([]);
  } finally {
    await s.close();
  }
});

test("a no with words reaches the model in one write, and the answer AGY goes on with is the same message's", async () => {
  const { s, file, id, record } = answering([{ name: "mcp_probe_echo", args: { word: "a" } }]);
  try {
    s.show(asksTool("probe/echo"));
    expect(await answer(s, { behavior: "deny", message: "use b" })).toBe("answered");
    expect(s.writes).toEqual([`${DOWN.repeat(TO_NO)}\t${paste("use b")}${ENTER}`]);
    // AGY writes the words down as an input of its own, which is no message of Desktop's.
    const after =
      row("use b", WORDS_STEP) + line({ ...JSON.parse(asksFor(WORDS_STEP + 1, [])), content: "done with b" });
    writeFileSync(file, record + doneAt(2) + after);
    s.show(panel);
    receiveHook(s.wall, {
      payload: { conversationId: ROOT, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
      gone: new Promise<void>(() => undefined),
      answer: (): void => undefined,
    });
    expect(results(s)).toMatchObject([{ [wireNames.userMessageUuid]: id, result: "done with b" }]);
    expect(s.frames.filter((frame) => frame.state === "started")).toHaveLength(1);
  } finally {
    await s.close();
  }
});

test.each([
  ["a no without words", { behavior: "deny" }],
  ["a no that stops the turn", { behavior: "deny", message: "stop", interrupt: true }],
  ["a yes to another command", { behavior: "allow", updatedInput: command("rm a") }],
])("%s is AGY's own cancel key, and AGY's notice ends the turn", async (_, response) => {
  const { s, id } = answering(runs("touch a"));
  try {
    s.show(asksCommand("touch a"));
    await answer(s, response);
    expect(s.writes).toEqual([ESCAPE]);
    expect(results(s)).toEqual([]);
    stopped(s);
    stopped(s);
    expect(results(s)).toMatchObject([
      {
        [wireNames.userMessageUuid]: id,
        ...Object.fromEntries([["terminal_reason", "aborted_streaming"]]),
      },
    ]);
    expect(s.writes).toEqual([ESCAPE]);
  } finally {
    await s.close();
  }
});

test.each([
  ["a plain no", {}, [ESCAPE]],
  ["a yes", { behavior: "allow" }, [ENTER]],
])(
  "after %s, AGY's question drawn once more with its call already recorded as over is not asked again",
  async (_, said, keys) => {
    const { s, file, record } = answering(runs("touch a"));
    try {
      s.show(asksCommand("touch a"));
      await answer(s, { behavior: "deny", ...said });
      writeFileSync(file, record + doneAt(WORDS_STEP - 1));
      s.show(asksCommand("touch a"));
      expect([cards(s).length, withdrawn(s)]).toEqual([1, []]);
      expect(s.writes).toEqual(keys);
    } finally {
      await s.close();
    }
  },
);

test("two calls with the same words are asked about one after the other, each under its own name", async () => {
  const { s, file, record } = answering(runs("touch a", "touch a"));
  try {
    before(s, { step: 2, id: "one", args: command("touch a") });
    before(s, { step: 3, id: "two", args: command("touch a") });
    s.show(asksCommand("touch a"));
    await answer(s, { behavior: "allow" });
    writeFileSync(file, record + doneAt(2));
    s.show(asksCommand("touch a"));
    await answer(s, { behavior: "allow" });
    const names = cards(s).map((frame) => recordField(frame, "request")?.[wireNames.nativeToolUseId]);
    expect(names).toEqual(["one", "two"]);
    expect(s.writes).toEqual([ENTER, ENTER]);
  } finally {
    await s.close();
  }
});

/** AGY's editor half drawn over its question: what it said before is there, and the list is not gone yet. */
const LEFTOVER = [
  "",
  bar,
  "> work",
  "",
  "● Ran a command (ctrl+o",
  "> 1. Yes, run command",
  "  4. No, cancel",
].join("\n");
test("a Stop over AGY's question takes the card back, types AGY's key, and is answered by AGY's notice", async () => {
  const { s, id, file, record } = answering(runs("touch a"));
  try {
    s.show(asksCommand("touch a"));
    const card = newest(s);
    const stop = { type: "control_request", name: "interrupt", id: "stop", payload: {} } as const;
    expect(await s.control(stop)).toBe("transferring");
    expect([withdrawn(s), s.writes]).toEqual([[card], [ESCAPE]]);
    // AGY has written the call down as over, and draws its question once more on the way to its editor.
    writeFileSync(file, record + doneAt(2));
    s.show(asksCommand("touch a"));
    s.show(LEFTOVER);
    stopped(s);
    expect([cards(s).length, withdrawn(s)]).toEqual([1, [card]]);
    expect(s.frames.filter((frame) => frame.type === "control_response")).toMatchObject([
      { response: { [wireNames.requestId]: "stop", response: { interrupted: true } } },
    ]);
    expect(results(s)).toMatchObject([{ [wireNames.userMessageUuid]: id }]);
  } finally {
    await s.close();
  }
});

test("messages sent while AGY asks go back into the input box together with a Stop, and a later one is typed", async () => {
  const { s } = answering(runs("touch a"));
  const payload = Object.fromEntries([["client_id", "desktop-2"]]);
  try {
    await s.control({ type: "control_request", name: "ui_attach", id: "window", payload });
    s.show(asksCommand("touch a"));
    const waiting = ["B", "C"].map((text) => user(crypto.randomUUID(), text, "next"));
    const ids = waiting.map(({ id }) => id);
    const sent = waiting.map((message) => s.bound.read(encodeDesktop(message)));
    const stop = { type: "control_request", name: "interrupt", id: "stop", payload: {} } as const;
    expect(await s.control(stop)).toBe("transferring");
    stopped(s);
    await Promise.all(sent);
    const reply = s.frames.findLast(
      (frame) => recordField(frame, "response")?.[wireNames.requestId] === "stop",
    );
    expect(reply).toMatchObject({ response: { response: { interrupted: true, cancelled: ids } } });
    // Each goes back once. A Stop that comes again finds none on the way, and nothing to stop.
    expect(await s.control({ ...stop, id: "again" })).toBe("local");
    expect(s.writes).toEqual([ESCAPE]);
    expect(s.frames.filter((frame) => frame.state === "cancelled").map((f) => f.command_uuid)).toEqual(ids);
    const fills = s.frames
      .map((frame) => recordField(frame, "request"))
      .filter((r) => r?.subtype === "ui_prompt_fill");
    expect(fills).toMatchObject([{ text: " B\nC" }]);
    s.bound.read(encodeDesktop(user(crypto.randomUUID(), "D")));
    expect(s.writes).toEqual([ESCAPE, `${paste("D")}\r`]);
  } finally {
    await s.close();
  }
});

test.each([
  ["a yes", undefined, ENTER],
  ["word that Desktop could not ask", "callback failed", ESCAPE],
])(
  "%s that comes while AGY draws is typed when its question is on the screen again",
  async (_, error, key) => {
    const { s } = answering(runs("touch a"));
    try {
      s.show(asksCommand("touch a"));
      s.show(HALF);
      const given = s.reply(newest(s), { behavior: "allow" }, error);
      s.show(HALF);
      expect(s.writes).toEqual([]);
      s.show(asksCommand("touch a"));
      expect(await given).toBe("answered");
      expect(s.writes).toEqual([key]);
    } finally {
      await s.close();
    }
  },
);

test("an answer that comes while AGY draws types nothing when its question is gone from the next screen", async () => {
  const { s } = answering(runs("touch a", "touch b"));
  try {
    s.show(asksCommand("touch a"));
    s.show(HALF);
    const late = answer(s, { behavior: "allow" });
    s.show(asksCommand("touch b"));
    expect(await late).toBe("expired");
    s.show(HALF);
    const later = answer(s, { behavior: "allow" });
    s.show(panel);
    expect(await later).toBe("expired");
    expect(s.writes).toEqual([]);
  } finally {
    await s.close();
  }
});
