/** Only the isolated construction is available here. Supplied stimuli never represent native observations. */
import { Database } from "bun:sqlite";
import { stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { desktopMock, type Exchange } from "../../stream/_desktop-mock.adapter.ts";
import {
  a,
  answers,
  b,
  callbacks,
  opener,
  requests,
  session,
  user,
  uuid,
  variants,
} from "../../translators/_desktop-cases.ts";
import { examples } from "../../translators/_desktop-events.ts";
import { clickCases, clickTrace } from "../../translators/_desktop-steering.ts";
import { callbackIntents, requestIntents } from "../../translators/desktop-vocabulary.policy.ts";
import {
  incoming,
  outgoing,
  readDesktopOutput,
  replyToDesktopCallback,
  routing,
} from "../../translators/desktop-wire.policy.ts";
import { type BoundaryRead, DirectAgy } from "./agy-direct.adapter.ts";
import { witnessedTarget } from "./agy-direct-actions.adapter.ts";
import { observedReport } from "./agy-direct-report.service.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";

async function run(root: string) {
  let next = 5000;
  const id = () => uuid(++next);
  const effects: { label: string; value: BoundaryRead | JsonRecord }[] = [];
  const owner = uuid(99);
  const adapter = new DirectAgy({
    opening: { conversation: undefined },
    binary: "agy",
    hookDirectory: "<private-hooks>",
    uuid: id,
    capture: (value) => effects.push({ label: last().label, value }),
  });
  const client = desktopMock(adapter, root, session, id);
  function last(): Exchange {
    const r = client.records.at(-1);
    if (!r) throw new Error("missing observation context");
    return r;
  }
  const routes = adapter.routes;
  if (!routes) throw new Error("binding missing");
  const trace = clickCases().map((config) => ({ config, ...clickTrace(config) }));
  const host = callbacks();
  const hook = (label: string, payload: JsonRecord) => {
    const fixture = { conversationId: owner, ...payload };
    const event = client.start(label);
    event.supplied = fixture;
    const gone = Promise.withResolvers<void>();
    const run = hookRunOf({
      payload: fixture,
      gone: gone.promise,
      answer: (reply) =>
        effects.push({
          label: last().label,
          value: { channel: "hook", conversation: fixture.conversationId, reply },
        }),
    });
    if (!run) throw new Error("unreadable supplied hook");
    routes.take(run);
    return { gone, frame: event.output[0] };
  };
  const raw = (label: string, frame: JsonRecord) => {
    client.start(label).supplied = frame;
    adapter.line(JSON.stringify(frame), routes.observe);
  };
  const send = client.send;
  try {
    send("before-init", user(a, "A"));
    const controls = requests();
    for (const command of controls) if (command.name === "initialize") send("out/" + command.name, command);
    for (const [i, entry] of variants.entries())
      if (entry.type === "control_request" && entry.name === "initialize") send("variant/" + i, entry);
    const opening = send("launch/settings", {
      type: "control_request",
      id: uuid(601),
      name: "initialize",
      data: {
        settings: { model: "example-model", effortLevel: "low" },
        additionalDirectories: ["./workspace"],
        hooks: { PreToolUse: [{ matcher: "view_file", hookCallbackIds: ["hook_0"], onFailure: "block" }] },
      },
    });
    if (opening.received?.kind !== "open" || !opening.received.review)
      throw new Error("invalid registration");
    if (!routes.review) throw new Error("missing bound callback address");
    send("launch/reject", {
      type: "control_request",
      id: uuid(602),
      name: "initialize",
      data: { hooks: { PreToolUse: [{ matcher: "*", hookCallbackIds: ["h1", "h2"] }] } },
    });
    // No fake owner process. Bind an explicit identity fixture for cases requiring a session.
    adapter.opening = uuid(610);
    raw("launch/supplied-init", {
      event: "init",
      conversation_id: owner,
      init: {
        model: "example-model",
        cwd: "/synthetic",
        permission_mode: "default",
        tools: ["read_file", "view_file", "ask_question"],
      },
    });
    for (const command of controls) if (command.name !== "initialize") send("out/" + command.name, command);
    for (const [i, entry] of variants.entries())
      if (entry.type !== "control_request" || entry.name !== "initialize") send("variant/" + i, entry);
    for (const [i, line] of [
      "{",
      "[]",
      "null",
      '{"type":"control_request","request":{"subtype":"get_usage"}}',
      '{"type":"control_request","request_id":"bad","request":{"subtype":"unknown_probe"}}',
      '{"type":"control_response","response":{}}',
      '{"type":"user","uuid":"bad","message":{"role":"assistant","content":"X"}}',
      '{"type":"control_request","request_id":"bad","request":{"subtype":"set_message_waiting","waiting":"false"}}',
      '{"type":"control_request","request_id":"bad","request":{"subtype":"update_queued_message","priority":"now"}}',
    ].entries())
      client.malformed("negative/" + i, line);
    for (const type of Object.keys(routing).filter((name) => !name.startsWith("remote_"))) {
      client.malformed("reserved/" + type, JSON.stringify({ type, request_id: id() }));
    }
    for (const ask of host) {
      const event = client.supply("in/" + ask.name, {
        kind: "hostRequest",
        name: ask.name,
        fields: ask.data,
        id: ask.id,
      });
      if (
        event.output.length !== 1 ||
        readDesktopOutput(JSON.stringify(event.output[0]))?.variants[1] !== ask.name
      )
        throw new Error("callback projection mismatch");
      send("reply/" + ask.name, replyToDesktopCallback(ask, answers[ask.name]));
    }
    // The only state injected here is a caller-owned address, never acceptance or execution.
    adapter.input = opener;
    for (const [i, series] of trace.entries()) {
      for (const [j, cmd] of series.sent.entries()) send("click/" + i + "/" + j, cmd);
    }
    const request = (label: string, fields: JsonRecord) =>
      hook(label, { hookEventName: "PreToolUse", ...fields });
    const call = (name: string, callId: string, args: JsonRecord = {}) => ({
      toolCall: { name, id: callId, args },
    });
    function rid(frame?: JsonRecord): string {
      const name = stringField(frame, "request_id");
      if (!name) throw new Error("supplied callback was not projected");
      return name;
    }
    const issue = (label: string, key: string, toolUseId: string, behavior: string) =>
      send(label, { type: "control_response", id: key, result: { behavior, toolUseID: toolUseId } });
    send("launch/duplicate", { type: "control_request", id: id(), name: "initialize", data: {} });
    const review = request("review/check", call("view_file", "call-r1", { path: "review.txt" }));
    send("review/blocked", {
      type: "control_response",
      id: rid(review.frame),
      result: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } },
    });
    send("review/late", { type: "control_response", id: rid(review.frame), result: { continue: true } });
    const check = request("review/second", call("view_file", "call-r2", { path: "review.txt" }));
    const original = send("review/continue", {
      type: "control_response",
      id: rid(check.frame),
      result: { continue: true },
    });
    issue("review/then-deny", rid(original.output[0]), "call-r2", "deny");
    const same = request("permission/unchanged", call("read_file", "call-u", { path: "review.txt" }));
    send("permission/unchanged-answer", {
      type: "control_response",
      id: rid(same.frame),
      result: { behavior: "allow", toolUseID: "call-u", updatedInput: { path: "review.txt" } },
    });
    const mutation = request("permission/changed", call("read_file", "call-c", { path: "review.txt" }));
    send("permission/changed-answer", {
      type: "control_response",
      id: rid(mutation.frame),
      result: { behavior: "allow", toolUseID: "call-c", updatedInput: { path: "not-requested.txt" } },
    });
    const invalidReview = request("review/modified", call("view_file", "call-r3", { path: "review.txt" }));
    send("review/mutation", {
      type: "control_response",
      id: rid(invalidReview.frame),
      result: {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput: { path: "other.txt" },
        },
      },
    });
    const missing = request("permission/denied", call("read_file", "call-0", { path: "review.txt" }));
    send("permission/deny", {
      type: "control_response",
      id: rid(missing.frame),
      result: { behavior: "deny", toolUseID: "call-0" },
    });
    const permit = request("permission/root", call("read_file", "call-1", { path: "review.txt" }));
    const child = request("permission/child", {
      ...call("read_file", "call-2", { path: "other.txt" }),
      conversationId: uuid(98),
      rootConversationId: owner,
    });
    issue("permission/wrong-child", rid(child.frame), "call-1", "allow");
    send("permission/cancel", { type: "control_cancel_request", id: rid(child.frame) });
    issue("permission/late", rid(child.frame), "call-2", "allow");
    issue("permission/allow", rid(permit.frame), "call-1", "allow");
    const question = request(
      "question/ask",
      call("ask_question", "question-1", { questions: [{ question: "Color?", options: ["Red", "Blue"] }] }),
    );
    send("question/answer", {
      type: "control_response",
      id: rid(question.frame),
      result: { behavior: "allow", toolUseID: "question-1", updatedInput: { answers: { "Color?": "Blue" } } },
    });
    const another = request(
      "question/other",
      call("ask_question", "question-2", { questions: [{ question: "Color?", options: ["Red", "Blue"] }] }),
    );
    send("question/wrong-call", {
      type: "control_response",
      id: rid(another.frame),
      result: { behavior: "allow", toolUseID: "question-1", updatedInput: { answers: { "Color?": "Blue" } } },
    });
    send("question/wrong-answer", {
      type: "control_response",
      id: rid(another.frame),
      result: {
        behavior: "allow",
        toolUseID: "question-2",
        updatedInput: { answers: { "Different?": "Blue" } },
      },
    });
    const expired = request("permission/expiring", call("read_file", "call-3"));
    client.start("permission/withdrawn");
    expired.gone.resolve();
    await expired.gone.promise;
    issue("permission/withdrawn-late", rid(expired.frame), "call-3", "allow");
    send("close/busy", {
      type: "control_request",
      id: id(),
      name: "end_session",
      data: { reason: "host_closing" },
    });
    const children = [uuid(98), uuid(97)];
    raw("activity/children", {
      event: "step_update",
      conversation_id: owner,
      step_update: {
        conversation_id: owner,
        step_type: "subagent",
        state: "ACTIVE",
        step_index: 1,
        subagent_info: {
          subagents: children.map((conversationId, i) => ({
            conversation_id: conversationId,
            role: "child-" + i,
          })),
        },
      },
    });
    raw("activity/tool", {
      event: "step_update",
      conversation_id: owner,
      step_update: {
        conversation_id: owner,
        step_type: "tool",
        step_index: 2,
        state: "ACTIVE",
        tool_name: "read_file",
        duration_seconds: 0.2,
      },
    });
    for (const child of children)
      hook("child/" + child, {
        hookEventName: "PreInvocation",
        conversationId: child,
        rootConversationId: owner,
      });
    send("child/stop-one", {
      type: "control_request",
      id: id(),
      name: "stop_task",
      data: { task_id: uuid(98) },
    });
    send("child/other-output", {
      type: "control_request",
      id: id(),
      name: "get_task_output",
      data: { task_id: uuid(97) },
    });
    send("child/unknown", {
      type: "control_request",
      id: id(),
      name: "stop_task",
      data: { task_id: "missing" },
    });
    client.start("child/sibling-preserved").supplied = { remaining: [...routes.children.keys()] };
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
      data: { for_user_message_uuids: [b] },
    });
    send("interrupt/scoped", {
      type: "control_request",
      id: id(),
      name: "interrupt",
      data: { for_user_message_uuids: [opener] },
    });
    send("interrupt/expired", {
      type: "control_request",
      id: id(),
      name: "interrupt",
      data: { for_user_message_uuids: [opener] },
    });
    const detail = { step_type: "agent_response", step_index: 3, state: "ACTIVE", text_delta: "A" };
    raw("stream/foreign", { event: "step_update", conversation_id: uuid(77), step_update: detail });
    raw("stream/start", { event: "step_update", conversation_id: owner, step_update: detail });
    raw("stream/delta", {
      event: "step_update",
      conversation_id: owner,
      step_update: { ...detail, text_delta: "B" },
    });
    hook("stream/stop", { hookEventName: "Stop" });
    raw("stream/error", {
      event: "result",
      conversation_id: owner,
      result: { status: "ERROR", error: "offline" },
    });
    raw("stream/duplicate", {
      event: "result",
      conversation_id: owner,
      result: { status: "ERROR", error: "late" },
    });
    raw("activity/late", {
      event: "step_update",
      conversation_id: owner,
      step_update: {
        conversation_id: owner,
        step_type: "tool",
        step_index: 2,
        state: "ACTIVE",
        tool_name: "read_file",
      },
    });
    adapter.input = b;
    raw("interrupt/explicit-result", {
      event: "result",
      conversation_id: owner,
      result: { status: "ERROR", finished_reason: "interrupted" },
    });
    adapter.input = b;
    raw("recovery/partial", { event: "step_update", conversation_id: owner, step_update: detail });
    client.start("recovery/disconnect");
    adapter.disconnect();
    send("recovery/late", user(a, "A"));
  } finally {
    await client.close();
  }
  if (adapter.owner || adapter.actions) throw new Error("physical dependency created");
  const db = new Database(client.path, { readonly: true });
  const journal = db
    .query("SELECT seq,direction,phase,operation,correlation FROM exchange ORDER BY seq")
    .all();
  db.close();
  const task = owner + "/task-7";
  const witness = { task, callId: "call-7", token: "synthetic" };
  const targetChecks = {
    exact: witnessedTarget(witness, owner, task) === task,
    call: witnessedTarget(witness, owner, "call-7") === task,
    sibling: witnessedTarget(witness, owner, owner + "/task-8") === undefined,
    foreign: witnessedTarget(witness, uuid(98), task) === undefined,
    absent: witnessedTarget(undefined, owner, task) === undefined,
    ambiguous: witnessedTarget("ambiguous", owner, task) === undefined,
    unreadable: witnessedTarget("unreadable", owner, task) === undefined,
    malformed: witnessedTarget({ ...witness, task: owner + "/task-7/other" }, owner, "call-7") === undefined,
  };
  const suppliedSteps = [
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "first",
      input_tokens: 7,
      output_tokens: 2,
      cache_read_tokens: 1,
    },
    { type: "PLANNER_RESPONSE", status: "ERROR", model: "unused", input_tokens: 999 },
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "last",
      input_tokens: 5,
      output_tokens: 3,
      cache_read_tokens: 2,
    },
  ];
  const reports = (["settings", "usage", "context"] as const).map((kind) =>
    observedReport({ kind, id: id() }, "initial", suppliedSteps.map((s) => JSON.stringify(s)).join("\n")),
  );
  return {
    targetChecks,
    suppliedSteps,
    reports,
    vocabulary: { outgoing, incoming, requestIntents, callbackIntents },
    host,
    trace,
    events: examples(),
    records: client.records,
    effects,
    journal,
  };
}

export { run };
