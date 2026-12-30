/** Only the isolated construction is available here. Supplied stimuli never represent native observations. */
import { user } from "../../translators/_desktop-cases.ts";
import { a, b, opener, uuid } from "../../translators/_desktop-samples.ts";
import { desktopKeys } from "../../translators/desktop-keys.policy.ts";
import { order, type Scene } from "./_desktop-scenes.adapter.ts";

function activity(scene: Scene): void {
  const { owner, id, raw, send } = scene;
  // Exercise steering into an addressed AGY step. A Desktop request ID
  // by itself says nothing about whether AGY picked up the input.
  raw("activity/input", {
    event: "step_update",
    [desktopKeys.conversationId]: owner,
    [desktopKeys.stepUpdate]: {
      [desktopKeys.conversationId]: owner,
      [desktopKeys.stepType]: "user_input",
      [desktopKeys.stepIndex]: 0,
      state: "DONE",
    },
  });
  send("close/busy", {
    type: "control_request",
    id: id(),
    name: "end_session",
    payload: { reason: "host_closing" },
  });
  const children = [uuid(order.child), uuid(order.sibling)];
  raw("activity/children", {
    event: "step_update",
    [desktopKeys.conversationId]: owner,
    [desktopKeys.stepUpdate]: {
      [desktopKeys.conversationId]: owner,
      [desktopKeys.stepType]: "subagent",
      state: "ACTIVE",
      [desktopKeys.stepIndex]: 1,
      [desktopKeys.subagentInfo]: {
        subagents: children.map((conversationId, i) => ({
          [desktopKeys.conversationId]: conversationId,
          role: `child-${i}`,
        })),
      },
    },
  });
  raw("activity/tool", {
    event: "step_update",
    [desktopKeys.conversationId]: owner,
    [desktopKeys.stepUpdate]: {
      [desktopKeys.conversationId]: owner,
      [desktopKeys.stepType]: "tool",
      [desktopKeys.stepIndex]: 2,
      state: "ACTIVE",
      [desktopKeys.toolName]: "read_file",
      [desktopKeys.durationSeconds]: 0.2,
    },
  });
}
function childrenOf(scene: Scene): void {
  const { client, routes, owner, id, hook, send } = scene;
  const children = [uuid(order.child), uuid(order.sibling)];
  for (const child of children) {
    hook(`child/${child}`, {
      hookEventName: "PreInvocation",
      conversationId: child,
      rootConversationId: owner,
    });
  }
  send("child/stop-one", {
    type: "control_request",
    id: id(),
    name: "stop_task",
    payload: { [desktopKeys.taskId]: uuid(order.child), [desktopKeys.byPerson]: true },
  });
  hook("child/stop-cause", {
    hookEventName: "Stop",
    conversationId: uuid(order.child),
    rootConversationId: owner,
    terminationReason: "TERMINAL_CUSTOM_HOOK",
    fullyIdle: true,
  });
  send("child/other-output", {
    type: "control_request",
    id: id(),
    name: "get_task_output",
    payload: { [desktopKeys.taskId]: uuid(order.sibling) },
  });
  send("child/unknown", {
    type: "control_request",
    id: id(),
    name: "stop_task",
    payload: { [desktopKeys.taskId]: "missing" },
  });
  client.start("child/sibling-preserved").supplied = { remaining: [...routes.children.keys()] };
}
function opportunity(scene: Scene): void {
  const { id, hook, send } = scene;
  send("opportunity/no-root", user(a, "A", "now"));
  hook("opportunity/root", { hookEventName: "PreInvocation" });
  send("opportunity/one", {
    ...user(a, "A", "now"),
    content: [
      { type: "text", text: "A" },
      { type: "text", text: "B" },
    ],
  });
  send("opportunity/late", user(b, "B", "now"));
  hook("interrupt/hook", { hookEventName: "PreInvocation" });
  send("interrupt/wrong", {
    type: "control_request",
    id: id(),
    name: "interrupt",
    payload: { [desktopKeys.forUserMessageUuids]: [b] },
  });
  send("interrupt/scoped", {
    type: "control_request",
    id: id(),
    name: "interrupt",
    payload: { [desktopKeys.forUserMessageUuids]: [opener] },
  });
  send("interrupt/expired", {
    type: "control_request",
    id: id(),
    name: "interrupt",
    payload: { [desktopKeys.forUserMessageUuids]: [opener] },
  });
}
const detail = {
  [desktopKeys.stepType]: "agent_response",
  [desktopKeys.stepIndex]: 3,
  state: "ACTIVE",
  [desktopKeys.textDelta]: "A",
};
function streamOf(scene: Scene): void {
  const { owner, raw, hook } = scene;
  raw("stream/foreign", {
    event: "step_update",
    [desktopKeys.conversationId]: uuid(order.foreign),
    [desktopKeys.stepUpdate]: detail,
  });
  raw("stream/start", {
    event: "step_update",
    [desktopKeys.conversationId]: owner,
    [desktopKeys.stepUpdate]: detail,
  });
  raw("stream/delta", {
    event: "step_update",
    [desktopKeys.conversationId]: owner,
    [desktopKeys.stepUpdate]: { ...detail, [desktopKeys.textDelta]: "B" },
  });
  hook("stream/stop", { hookEventName: "Stop" });
  raw("stream/error", {
    event: "result",
    [desktopKeys.conversationId]: owner,
    result: { status: "ERROR", error: "offline" },
  });
  raw("stream/duplicate", {
    event: "result",
    [desktopKeys.conversationId]: owner,
    result: { status: "ERROR", error: "late" },
  });
}
function recovery(scene: Scene): void {
  const { adapter, client, owner, raw, send } = scene;
  raw("activity/late", {
    event: "step_update",
    [desktopKeys.conversationId]: owner,
    [desktopKeys.stepUpdate]: {
      [desktopKeys.conversationId]: owner,
      [desktopKeys.stepType]: "tool",
      [desktopKeys.stepIndex]: 2,
      state: "ACTIVE",
      [desktopKeys.toolName]: "read_file",
    },
  });
  adapter.input = b;
  raw("interrupt/explicit-result", {
    event: "result",
    [desktopKeys.conversationId]: owner,
    result: { status: "ERROR", [desktopKeys.finishedReason]: "interrupted" },
  });
  adapter.input = b;
  raw("recovery/partial", {
    event: "step_update",
    [desktopKeys.conversationId]: owner,
    [desktopKeys.stepUpdate]: detail,
  });
  client.start("recovery/disconnect");
  adapter.disconnect();
  send("recovery/late", user(a, "A"));
}

export { activity, childrenOf, opportunity, recovery, streamOf };
