import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { session } from "../../translators/_desktop-samples.ts";
import { desktopOperations } from "../../translators/desktop-operations.service.ts";
import { project, received } from "./_desktop-stdio.adapter.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";
import { plannerEnd, type Stop, stopEvidence } from "./agy-terminal-end.policy.ts";

const LATER_STEP = 6;

const planner = {
  source: "MODEL",
  type: "PLANNER_RESPONSE",
  status: "DONE",
  content: "**Finished**",
  [wireNames.stepIndex]: 7,
};
function notify(values: JsonRecord = {}): Stop | undefined {
  const hook = hookRunOf({
    payload: {
      conversationId: "owner",
      hookEventName: "Stop",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      ...values,
    },
    gone: new Promise<void>(() => undefined),
    answer: () => undefined,
  });
  if (!hook) {
    throw new Error("invalid supplied callback");
  }
  return stopEvidence(hook, "owner");
}
for (const stopFirst of [false, true]) {
  test(`root completion before render even with unresolved IDs, Stop first=${stopFirst}`, () => {
    let t: Stop | undefined;
    if (stopFirst) {
      t = notify();
    }
    let selectedObserved: (typeof planner)[];
    if (stopFirst) {
      selectedObserved = [];
    } else {
      selectedObserved = [planner];
    }
    expect(plannerEnd(selectedObserved, 1, t, false)).toBeUndefined();
    if (!stopFirst) {
      t = notify();
    }
    const result = plannerEnd([planner], 1, t, false);
    expect(result).toMatchObject({ source: "stop_and_planner", response: "**Finished**" });
    const out: JsonRecord[] = [];
    const endpoint = desktopOperations({ sessionId: session, uuid: () => crypto.randomUUID() }, (line) =>
      out.push(JSON.parse(line)),
    );
    endpoint.tell({ kind: "terminal", id: "root", status: "success", result: required(result) });
    endpoint.tell({ kind: "unresolvedInput", id: "unknown" });
    expect(received(out)).toEqual(out);
    expect(out.filter((o) => o.type === "result")).toMatchObject([
      { [wireNames.userMessageUuid]: "root", [wireNames.isError]: false },
    ]);
    expect(out.some((o) => o.state === "refused" || o.state === "started")).toBe(false);
    expect(out.at(-1)).toMatchObject({ subtype: "notification", [wireNames.commandUuid]: "unknown" });
  });
}
test("a stale, child, interrupted or non-idle hook cannot complete this root", () => {
  for (const v of [
    { conversationId: "child", rootConversationId: "owner" },
    { conversationId: "other" },
    { stepIdx: 3 },
    { stepIdx: 9 },
    { fullyIdle: false, conversationId: "child", rootConversationId: "owner" },
    { continuationActive: true },
    { terminationReason: "USER_CANCELED" },
    { terminationReason: "TERMINAL_CUSTOM_HOOK" },
    { error: "failed" },
  ]) {
    expect(plannerEnd([planner], 1, notify(v), false)).toBeUndefined();
  }
  expect(notify({ hookEventName: "PreInvocation" })).toBeUndefined();
  expect(notify({ error: "failed" })).toMatchObject({ termination: "failed" });
  const final = required(plannerEnd([planner], LATER_STEP, notify(), false));
  expect(final).toMatchObject({ step: 7 });
  expect(
    project([{ kind: "terminal", id: "late", status: "success", result: final }]).filter(
      (frame) => frame.type === "result",
    ),
  ).toMatchObject([
    {
      type: "result",
      [wireNames.userMessageUuid]: "late",
    },
  ]);
  expect(plannerEnd([planner], planner.step_index, notify(), false)).toBeUndefined();
});
test("partial text, later tools and new user input cannot complete a previous response", () => {
  const t = notify();
  // Input that was picked up and is still being worked on is shown as started, never as a result.
  expect(project([{ kind: "pickup", id: "running", step: 7 }]).some((f) => f.type === "result")).toBe(false);
  for (const extra of [
    { type: "USER_INPUT" },
    { status: "RUNNING" },
    { [wireNames.toolCalls]: [{ name: "work" }] },
    { source: "other" },
    { content: " " },
  ]) {
    expect(
      plannerEnd([planner, { ...planner, ...extra, [wireNames.stepIndex]: 8 }], 1, t, false),
    ).toBeUndefined();
  }
});
