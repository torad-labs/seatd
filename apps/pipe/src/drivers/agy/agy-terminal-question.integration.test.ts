import { expect, test } from "bun:test";
import { recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import type { Dispatch } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { agentAsks, agentPage, asksCommand, asksTool } from "./_agy-question-screens.policy.ts";
import {
  bar,
  liveEditor,
  type OwnershipScene,
  panel,
  paste,
  row,
  scene,
} from "./_ownership-scene.adapter.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";

const { join, mkdirSync, writeFileSync }: typeof fixture = fixture;
const ROOT = "owned";
const CHILD = "child";
const ENTER = "\r";
const ESCAPE = "\x1b";
const DOWN = ["\x1b[B", "\x1b[I"].join("");
/** How many rows AGY's first no stands under its yes. */
const TO_NO = 3;
const WORDS_STEP = 3;
const NOTICE = "  ⎿  Interrupted · What should Antigravity CLI do instead?";
const command = (shell: string): JsonRecord => ({ [wireNames.commandLine]: shell });
const line = (fields: JsonRecord): string => `${JSON.stringify(fields)}\n`;
/** The model asks for calls, at `step`. */
const asksFor = (step: number, calls: readonly { name: string; args: JsonRecord }[]): string =>
  line({
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    status: "DONE",
    content: "",
    [wireNames.stepIndex]: step,
    [wireNames.toolCalls]: [...calls],
  });
const runs = (...lines: string[]): { name: "run_command"; args: JsonRecord }[] =>
  lines.map((one) => ({ name: "run_command", args: command(one) }));
const doneAt = (step: number): string =>
  line({ type: "GENERIC", source: "MODEL", status: "DONE", content: "ok", [wireNames.stepIndex]: step });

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
/** AGY answers a message of Desktop's, whose calls it has just written down. */
function answering(calls: readonly { name: string; args: JsonRecord }[]): {
  s: OwnershipScene;
  file: string;
  id: string;
  record: string;
} {
  const s = scene();
  const { file, live } = liveEditor(s);
  live([]);
  const message = user(crypto.randomUUID(), "work");
  s.bound.read(encodeDesktop(message));
  const record = row("work", 0) + asksFor(1, calls);
  writeFileSync(file, record);
  live([]);
  s.writes.length = 0;
  return { s, file, id: message.id, record };
}
const cards = (s: OwnershipScene): JsonRecord[] =>
  s.frames.filter((frame) => recordField(frame, "request")?.subtype === "can_use_tool");
const newest = (s: OwnershipScene): string => stringField(cards(s).at(-1), "request_id") ?? "";
const withdrawn = (s: OwnershipScene): unknown[] =>
  s.frames.filter((frame) => frame.type === "control_cancel_request").map((frame) => frame.request_id);
const results = (s: OwnershipScene): JsonRecord[] => s.frames.filter((frame) => frame.type === "result");
const answer = (s: OwnershipScene, response: JsonRecord): Dispatch | Promise<Dispatch> =>
  s.reply(newest(s), response);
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

test("a Stop over AGY's question takes the card back, types AGY's key, and is answered by AGY's notice", async () => {
  const { s, id } = answering(runs("touch a"));
  try {
    s.show(asksCommand("touch a"));
    const card = newest(s);
    const stop = { type: "control_request", name: "interrupt", id: "stop", payload: {} } as const;
    expect(await s.control(stop)).toBe("transferring");
    expect([withdrawn(s), s.writes]).toEqual([[card], [ESCAPE]]);
    stopped(s);
    expect(s.frames.filter((frame) => frame.type === "control_response")).toMatchObject([
      { response: { [wireNames.requestId]: "stop", response: { interrupted: true } } },
    ]);
    expect(results(s)).toMatchObject([{ [wireNames.userMessageUuid]: id }]);
  } finally {
    await s.close();
  }
});

/** An agent of this chat's that wants to run one command. */
function withAgent(line_: string): OwnershipScene {
  const { s } = answering([]);
  const folder = join(s.dir, "brain", CHILD, ".system_generated", "logs");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "transcript_full.jsonl"), asksFor(0, runs(line_)));
  s.wall.routes.tasks.children.set(CHILD, { root: ROOT, task: CHILD, call: "spawn", category: "agent" });
  return s;
}
test("an agent's question is asked in its name, holds nothing back, and a yes is AGY's key for it", async () => {
  const s = withAgent("touch c");
  try {
    s.show(agentAsks("Runner", "touch c"));
    expect(cards(s)).toMatchObject([
      {
        request: {
          [wireNames.agentId]: CHILD,
          input: command("touch c"),
          [wireNames.toolName]: "run_command",
        },
      },
    ]);
    // Nobody has answered it, and the chat's editor is free: a message goes through.
    expect(s.bound.read(encodeDesktop(user(crypto.randomUUID(), "hello")))).toBe("transferring");
    expect(s.writes).toEqual([`${paste("hello")}${ENTER}`]);
    s.show(agentAsks("Runner", "touch c"));
    expect(await answer(s, { behavior: "allow" })).toBe("answered");
    expect(s.writes.at(-1)).toBe("\x0b");
    expect(cards(s)).toHaveLength(1);
  } finally {
    await s.close();
  }
});

test.each([
  ["the same question, is refused there", "touch c", "2\x1b"],
  ["another question, is only closed", "touch d", "\x1b"],
])("an agent's question refused opens that agent's page, which, when it shows %s", async (_, shown, keys) => {
  const s = withAgent("touch c");
  try {
    s.show(agentAsks("Runner", "touch c"));
    expect(await answer(s, { behavior: "deny", message: "no" })).toBe("answered");
    s.show(agentAsks("Runner", "touch c"));
    expect(s.writes).toEqual(["\x1bj"]);
    s.show(agentPage("Runner", shown));
    s.show(agentPage("Runner", shown));
    s.show(panel);
    expect(s.writes).toEqual(["\x1bj", keys]);
    expect(cards(s)).toHaveLength(1);
  } finally {
    await s.close();
  }
});
