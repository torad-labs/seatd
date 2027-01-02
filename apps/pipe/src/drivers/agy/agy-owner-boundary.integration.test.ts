import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { a, b } from "../../translators/_desktop-samples.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import {
  liveEditor,
  type OwnershipScene,
  panel,
  paste,
  queue,
  row,
  scene,
} from "./_ownership-scene.adapter.ts";
import { driver } from "./_terminal-input.adapter.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";

const { join, mkdirSync, writeFileSync }: typeof fixture = fixture;
const KEY_INTERVAL = 400;
const LAST = 4;
const SECOND = 3;
const interrupt = { type: "control_request", name: "interrupt", id: "stop", payload: {} } as const;
const childInfo = "subagent_info";
const stop = { hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL" };

function owner(s: OwnershipScene): string {
  const dir = join(s.dir, "brain", "root", ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "transcript_full.jsonl");
  writeFileSync(path, "");
  let now = 0;
  Object.assign(s.wall.queries, { identity: { conversation: "root", model: undefined } });
  Object.assign(s.wall, { listener: { close: (): void => undefined } });
  Object.assign(s.wall.keyboard, {
    clock: () => {
      now += KEY_INTERVAL;
      return now;
    },
  });
  return path;
}
function hook(s: OwnershipScene, payload: JsonRecord): JsonRecord[] {
  const answers: JsonRecord[] = [];
  receiveHook(s.wall, {
    payload: { conversationId: "root", ...payload },
    gone: new Promise<void>(() => undefined),
    answer: (value: JsonRecord): void => {
      answers.push(value);
    },
  });
  return answers;
}
function pair(input: string, index: number): string {
  const lines = [
    {
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      [wireNames.stepIndex]: index,
      content: ["<USER_REQUEST>", input, "</USER_REQUEST>"].join("\n"),
    },
    {
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      [wireNames.stepIndex]: index + 1,
      content: `reply ${input}`,
    },
  ];
  return lines.map((line) => `${JSON.stringify(line)}\n`).join("");
}

for (const event of ["PreInvocation", "PreToolUse"]) {
  test(`an idle Desktop Stop cannot change the next ${event} exchange`, async () => {
    const s = scene();
    try {
      owner(s);
      const outcome = s.control(interrupt);
      expect(s.bound.read(encodeDesktop(user(b, "B")))).toBe("transferring");
      const answers = hook(s, {
        hookEventName: event,
        stepIdx: 1,
        toolCall: { name: "read_file", id: "call-B", args: {} },
      });
      expect(answers.some((v) => v.terminationBehavior === "terminate" || v.decision === "deny")).toBe(false);
      expect(s.writes).toEqual([`${paste("B")}\r`]);
      expect(await outcome).toBe("local");
      expect(s.frames.some((f) => f.type === "control_response")).toBe(true);
    } finally {
      await s.close();
    }
  });
}
const AFTER_BOTH: unknown[] = [
  "transferring",
  "transferring",
  { [wireNames.userMessageUuid]: a, [wireNames.isError]: false, result: "reply A" },
];
const results = (s: OwnershipScene): JsonRecord[] => s.frames.filter((f) => f.type === "result");
/** AGY answers A whole and reads B, and its Stop for A never comes. */
function independent(s: OwnershipScene): unknown[] {
  const path = owner(s);
  const firstWrite = s.bound.read(encodeDesktop(user(a, "A")));
  const first = pair("A", 1);
  writeFileSync(path, first);
  s.show(panel);
  const secondWrite = s.bound.read(encodeDesktop(user(b, "B")));
  writeFileSync(path, first + pair("B", SECOND));
  s.show(panel);
  return [firstWrite, secondWrite, ...results(s)];
}
for (const failure of [false, true]) {
  test(`A, whose Stop was lost, ends when AGY reads B, and B's Stop ends B alone, failure=${failure}`, async () => {
    const s = scene();
    try {
      expect(independent(s)).toMatchObject(AFTER_BOTH);
      const last = { ...stop, ...(failure && { error: "B failed" }) };
      hook(s, last);
      hook(s, last);
      expect(results(s)).toHaveLength(2);
      expect(results(s)[1]).toMatchObject({
        [wireNames.userMessageUuid]: b,
        [wireNames.isError]: failure,
      });
      expect(results(s)[1]?.result === "reply B").toBe(!failure);
    } finally {
      await s.close();
    }
  });
}
test.each([
  ["a reason nobody here knows", { terminationReason: "MAX_STEPS" }, "reply B", []],
  ["no reason", { terminationReason: "" }, "reply B", []],
  ["no words", {}, "", []],
  // What AGY wrote before either of these is no answer of its own.
  ["a tool called last", {}, "", [{ [wireNames.toolCalls]: [{ name: "work" }] }]],
  ["its last words cut short", {}, "", [{ status: "RUNNING" }]],
])("AGY's Stop ends its answer also with %s, once", async (_, given, result, later) => {
  const s = scene();
  try {
    const path = owner(s);
    s.bound.read(encodeDesktop(user(b, "B")));
    const [input, reply] = pair("B", 1).split("\n");
    let said = result;
    if (later.length > 0) {
      said = "reply B";
    }
    const rows = [input, String(reply).replace("reply B", said)];
    const more = { ...JSON.parse(String(reply)), content: "more", [wireNames.stepIndex]: SECOND };
    rows.push(...later.map((fields) => JSON.stringify({ ...more, ...fields })));
    writeFileSync(path, rows.map((line) => `${line}\n`).join(""));
    s.show(panel);
    expect(results(s)).toEqual([]);
    hook(s, { ...stop, ...given });
    hook(s, { ...stop, error: "late" });
    expect(results(s)).toHaveLength(1);
    expect(results(s)).toMatchObject([
      { [wireNames.userMessageUuid]: b, [wireNames.isError]: false, result },
    ]);
  } finally {
    await s.close();
  }
});

test("AGY's Stop ends its answer while a command goes on, and what AGY says when that ends is a turn of its own", async () => {
  const s = scene();
  try {
    const path = owner(s);
    const state = (): unknown[] => s.frames.filter((f) => f.state === "running" || f.state === "idle");
    expect(s.bound.read(encodeDesktop(user(a, "A")))).toBe("transferring");
    const first = pair("A", 1);
    writeFileSync(path, first);
    s.show(panel);
    hook(s, { ...stop, fullyIdle: false });
    expect(results(s)).toMatchObject([{ [wireNames.userMessageUuid]: a, result: "reply A" }]);
    const news = pair("the command ended", SECOND).replace("USER_INPUT", "SYSTEM_MESSAGE");
    writeFileSync(path, first + news);
    s.show(panel);
    expect(results(s)).toHaveLength(1);
    hook(s, stop);
    hook(s, stop);
    expect(results(s)).toHaveLength(2);
    expect(results(s)[1]).toMatchObject({ result: "reply the command ended", [wireNames.isError]: false });
    expect(results(s)[1]).not.toHaveProperty(wireNames.userMessageUuid);
    expect(state()).toMatchObject(["running", "idle", "running", "idle"].map((x) => ({ state: x })));
    // Nobody's message is said to have started.
    expect(s.frames.filter((f) => f.state === "started")).toHaveLength(1);
  } finally {
    await s.close();
  }
});

const next = (id: string, text = id) =>
  ({ kind: "defer", id, priority: "next", parts: [text], isInput: true }) as const;
const click = { kind: "queueUpdate", id: "click", target: "A", priority: "now" } as const;
test("a Desktop message that was typed first is the one AGY's text names, also when two others could make it up", () => {
  using transport = driver();
  const { io, show, events, writes } = transport;
  io.submit(next("A", "x\ny"));
  show([]);
  io.submit(next("B", "x"));
  show(["x"]);
  io.submit(next("C", "y"));
  show(["x", "y"]);
  expect(io.control({ ...click, target: "B" })).toBe("local");
  expect(writes.at(-1)).toBe("\x1bm");
  expect(io.pickup("x\ny", LAST)).toEqual(["A"]);
  expect(io.pickup("x\ny", LAST)).toEqual(["B", "C"]);
  expect(events.filter((e) => e.kind === "pickup").map((e) => e.id)).toEqual(["A", "B", "C"]);
  show([]);
  expect(io.writable(next("D"))).toBeUndefined();
});
test("equal messages are read in the order they were typed, and an input of nobody's takes none of them", async () => {
  const s = scene();
  const started = (): unknown[] => s.frames.filter((f) => f.state === "started").map((f) => f.command_uuid);
  try {
    const { file, live } = liveEditor(s);
    const inputs = Array.from("ABC", () => user(crypto.randomUUID(), "A", "next"));
    const [first, second, third] = inputs.map((one) => one.id);
    queue(s, live, inputs);
    let rows = row("different", 0);
    for (const [index, expected] of [[], [first], [first, second], [first, second, third]].entries()) {
      if (index > 0) {
        rows += row("A", index);
      }
      writeFileSync(file, rows);
      live([]);
      live([]);
      expect(started()).toEqual(expected);
    }
    writeFileSync(file, rows + row("A", LAST));
    live([]);
    expect(started()).toHaveLength(inputs.length);
  } finally {
    await s.close();
  }
});

test("a failed child reports its own bound call once, leaving sibling and parent independent", async () => {
  const s = scene();
  try {
    owner(s);
    for (const [i, child] of ["left", "right"].entries()) {
      hook(s, {
        hookEventName: "PreToolUse",
        stepIdx: i,
        toolCall: { name: "invoke_subagent", id: child, args: {} },
      });
      s.wall.routes.tasks.step(
        {
          [wireNames.stepIndex]: i,
          [wireNames.stepType]: "subagent",
          state: "DONE",
          [childInfo]: { subagents: [{ [wireNames.conversationId]: child }] },
        },
        "root",
      );
    }
    expect(s.frames.filter((f) => f.subtype === "task_started")).toHaveLength(2);
    for (const child of ["left", "left", "right"]) {
      const answered = Promise.withResolvers<void>();
      receiveHook(s.wall, {
        payload: {
          ...stop,
          rootConversationId: "root",
          conversationId: child,
          ...(child === "left" && { error: "failure" }),
        },
        gone: answered.promise,
        answer: () => answered.resolve(),
      });
      await answered.promise;
    }
    expect(s.frames.filter((f) => f.subtype === "task_notification")).toMatchObject([
      { [wireNames.taskId]: "left", [wireNames.nativeToolUseId]: "left", status: "failed" },
      { [wireNames.taskId]: "right", [wireNames.nativeToolUseId]: "right", status: "completed" },
    ]);
    expect(s.bound.read(encodeDesktop(user(a, "parent")))).toBe("transferring");
    expect(s.writes).toEqual([`${paste("parent")}\r`]);
  } finally {
    await s.close();
  }
});
