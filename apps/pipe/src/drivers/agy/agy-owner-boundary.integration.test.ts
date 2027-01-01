import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { a, b } from "../../translators/_desktop-samples.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { type OwnershipScene, panel, paste, scene } from "./_ownership-scene.adapter.ts";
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
      expect(["unavailable", "no_transport"]).toContain(await outcome);
      expect(s.frames.some((f) => f.type === "control_response")).toBe(true);
    } finally {
      await s.close();
    }
  });
}
test("a live invocation accepts an interrupt immediately and never relays it to another invocation", async () => {
  const s = scene();
  try {
    owner(s);
    const active = hook(s, { hookEventName: "PreInvocation", stepIdx: 1 });
    await s.control(interrupt);
    expect(active).toEqual([{ terminationBehavior: "terminate" }]);
    const later = hook(s, { hookEventName: "PreInvocation", stepIdx: SECOND });
    expect(later.some((x) => x.terminationBehavior === "terminate")).toBe(false);
  } finally {
    await s.close();
  }
});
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
      const last = { ...stop, stepIdx: LAST, ...(failure && { error: "B failed" }) };
      hook(s, last);
      hook(s, last);
      // A's own Stop, come late, has nothing left to end.
      hook(s, { ...stop, stepIdx: 2 });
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
test("a Stop that names no step ends the newest input once, and a late one changes nothing", async () => {
  const s = scene();
  try {
    expect(independent(s)).toMatchObject(AFTER_BOTH);
    hook(s, stop);
    hook(s, { ...stop, error: "late" });
    hook(s, { ...stop, stepIdx: LAST });
    expect(results(s)).toHaveLength(2);
    expect(results(s)[1]).toMatchObject({
      [wireNames.userMessageUuid]: b,
      [wireNames.isError]: false,
      result: "reply B",
    });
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
test("a single ambiguous native row cannot acknowledge either of two independent identical pastes", () => {
  using transport = driver();
  const { io, show, writes, events } = transport;
  for (const id of ["A", "B"]) {
    io.submit(next(id, "same"));
    show([], "same");
    show([]);
  }
  expect(writes).toEqual([`${paste("same")}\r`, `${paste("same")}\r`]);
  expect(io.pickup("same", SECOND)).toEqual([]);
  expect(events.some((e) => e.kind === "pickup")).toBe(false);
  expect(io.writable(next("C"))).toBeUndefined();
});
test("an unobserved multiline A cannot absorb a native B and C group that AGY's own key sent", () => {
  using transport = driver();
  const { io, show, events, writes } = transport;
  io.submit(next("A", "x\ny"));
  show([]);
  io.submit(next("B", "x"));
  show([], "x");
  show(["x"]);
  io.submit(next("C", "y"));
  show(["x"], "y");
  show(["x", "y"]);
  expect(io.control({ ...click, target: "B" })).toBe("local");
  expect(writes.at(-1)).toBe("\x1bm");
  const ids = io.pickup("x\ny", LAST);
  expect([[], ["B", "C"]]).toContainEqual(ids);
  expect(events.some((e) => e.kind === "pickup" && e.id === "A")).toBe(false);
  show([]);
  expect(io.writable(next("D"))).toBeUndefined();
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
