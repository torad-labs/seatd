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
function independent(s: OwnershipScene): unknown[] {
  const path = owner(s);
  const firstWrite = s.bound.read(encodeDesktop(user(a, "A")));
  const first = pair("A", 1);
  writeFileSync(path, first);
  s.show(panel);
  const secondWrite = s.bound.read(encodeDesktop(user(b, "B")));
  writeFileSync(path, first + pair("B", SECOND));
  s.show(panel);
  return [firstWrite, secondWrite, s.frames.filter((f) => f.type === "result")];
}
for (const failure of [false, true]) {
  test(`A lost Stop cannot claim B's indexed result, failure=${failure}`, async () => {
    const s = scene();
    try {
      expect(independent(s)).toEqual(["transferring", "transferring", []]);
      const last = { ...stop, stepIdx: LAST, ...(failure && { error: "B failed" }) };
      hook(s, last);
      hook(s, last);
      const results = (): JsonRecord[] => s.frames.filter((f) => f.type === "result");
      expect(results()).toMatchObject([{ [wireNames.userMessageUuid]: b, [wireNames.isError]: failure }]);
      expect(results()[0]?.result === "reply B").toBe(!failure);
      hook(s, { ...stop, stepIdx: 2 });
      expect(results()).toMatchObject([
        { [wireNames.userMessageUuid]: b },
        { [wireNames.userMessageUuid]: a, result: "reply A" },
      ]);
    } finally {
      await s.close();
    }
  });
}
test("an unindexed late Stop cannot choose between A and B", async () => {
  const s = scene();
  try {
    expect(independent(s)).toEqual(["transferring", "transferring", []]);
    hook(s, { ...stop, error: "unaddressed" });
    hook(s, stop);
    expect(s.frames.some((f) => f.type === "result")).toBe(false);
    hook(s, { ...stop, stepIdx: LAST });
    expect(s.frames.filter((f) => f.type === "result")).toMatchObject([
      { [wireNames.userMessageUuid]: b, result: "reply B" },
    ]);
  } finally {
    await s.close();
  }
});

const next = (id: string, text = id) =>
  ({ kind: "defer", id, priority: "next", parts: [text], isInput: true }) as const;
const click = { kind: "queueUpdate", id: "click", target: "A", priority: "now" } as const;
for (const folded of [true, false]) {
  test(`no unissued click can hold a free editor without a transcript, folded=${folded}`, () => {
    using transport = driver();
    const { io, show, events, writes } = transport;
    if (folded) {
      io.submit(next("A", "one\ntwo"));
      show(["one…"]);
      io.submit(next("B"));
      show(["one…"], "B");
      show(["one…", "B"]);
    } else {
      io.submit(next("A"));
      show([], "A");
      show(["A"]);
      show([]);
    }
    io.control(click);
    show([]);
    expect(io.writable(next("C"))).toBeUndefined();
    io.submit(next("C"));
    show([], "C");
    show(["C"]);
    expect(writes.slice(-2)).toEqual([paste("C"), "\r"]);
    expect(writes).not.toContain("\x1bm");
    expect(events.filter((e) => e.id === "click")).toMatchObject([
      { kind: "unavailable", reason: "uncertain" },
    ]);
  });
}
test("a single ambiguous native row cannot acknowledge either of two independent identical pastes", () => {
  using transport = driver();
  const { io, show, writes, events } = transport;
  for (const id of ["A", "B"]) {
    io.submit(next(id, "same"));
    show([], "same");
    show([]);
  }
  expect(writes).toEqual([paste("same"), "\r", paste("same"), "\r"]);
  expect(io.pickup("same", SECOND)).toEqual([]);
  expect(events.some((e) => e.kind === "pickup")).toBe(false);
  expect(io.writable(next("C"))).toBeUndefined();
});
test("an unobserved multiline A cannot absorb a native B and C group", () => {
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
  io.control({ ...click, target: "B" });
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
