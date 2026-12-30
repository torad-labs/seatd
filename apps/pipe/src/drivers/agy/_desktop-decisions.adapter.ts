import { stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
/** Only the isolated construction is available here. Supplied stimuli never represent native observations. */
import type { Exchange } from "../../stream/_desktop-mock.adapter.ts";
import { uuid } from "../../translators/_desktop-samples.ts";
import { desktopKeys } from "../../translators/desktop-keys.policy.ts";
import { type HookCase, order, type Scene } from "./_desktop-scenes.adapter.ts";

const call = (name: string, callId: string, args: JsonRecord = {}): JsonRecord => ({
  toolCall: { name, id: callId, args },
});
function rid(frame?: JsonRecord): string {
  const name = stringField(frame, "request_id");
  if (name === undefined || name.length === 0) {
    throw new Error("supplied callback was not projected");
  }
  return name;
}
function helpers({ hook, send }: Scene): {
  request(label: string, fields: JsonRecord): HookCase;
  issue(
    label: string,
    key: string,
    { toolUseId, behavior }: { toolUseId: string; behavior: string },
  ): Exchange;
} {
  const request = (label: string, fields: JsonRecord): HookCase =>
    hook(label, { hookEventName: "PreToolUse", ...fields });
  const issue = (
    label: string,
    key: string,
    { toolUseId, behavior }: { toolUseId: string; behavior: string },
  ): Exchange =>
    send(label, {
      type: "control_response",
      id: key,
      result: { behavior, [desktopKeys.replyToolUseId]: toolUseId },
    });
  return { request, issue };
}
function review(scene: Scene): void {
  const { id, send } = scene;
  const { request, issue } = helpers(scene);
  send("launch/duplicate", { type: "control_request", id: id(), name: "initialize", payload: {} });
  const blocked = request("review/check", call("view_file", "call-r1", { path: "review.txt" }));
  send("review/blocked", {
    type: "control_response",
    id: rid(blocked.frame),
    result: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } },
  });
  send("review/late", { type: "control_response", id: rid(blocked.frame), result: { continue: true } });
  const check = request("review/second", call("view_file", "call-r2", { path: "review.txt" }));
  const original = send("review/continue", {
    type: "control_response",
    id: rid(check.frame),
    result: { continue: true },
  });
  issue("review/then-deny", rid(original.output[0]), { toolUseId: "call-r2", behavior: "deny" });
  const same = request("permission/unchanged", call("read_file", "call-u", { path: "review.txt" }));
  send("permission/unchanged-answer", {
    type: "control_response",
    id: rid(same.frame),
    result: {
      behavior: "allow",
      [desktopKeys.replyToolUseId]: "call-u",
      updatedInput: { path: "review.txt" },
    },
  });
  const mutation = request("permission/changed", call("read_file", "call-c", { path: "review.txt" }));
  send("permission/changed-answer", {
    type: "control_response",
    id: rid(mutation.frame),
    result: {
      behavior: "allow",
      [desktopKeys.replyToolUseId]: "call-c",
      updatedInput: { path: "not-requested.txt" },
    },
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
}
function permission(scene: Scene): void {
  const { owner, send } = scene;
  const { request, issue } = helpers(scene);
  const missing = request("permission/denied", call("read_file", "call-0", { path: "review.txt" }));
  send("permission/deny", {
    type: "control_response",
    id: rid(missing.frame),
    result: { behavior: "deny", [desktopKeys.replyToolUseId]: "call-0" },
  });
  const permit = request("permission/root", call("read_file", "call-1", { path: "review.txt" }));
  const child = request("permission/child", {
    ...call("read_file", "call-2", { path: "other.txt" }),
    conversationId: uuid(order.child),
    rootConversationId: owner,
  });
  issue("permission/wrong-child", rid(child.frame), { toolUseId: "call-1", behavior: "allow" });
  send("permission/cancel", { type: "control_cancel_request", id: rid(child.frame) });
  issue("permission/late", rid(child.frame), { toolUseId: "call-2", behavior: "allow" });
  issue("permission/allow", rid(permit.frame), { toolUseId: "call-1", behavior: "allow" });
}
async function questions(scene: Scene): Promise<void> {
  const { client, send } = scene;
  const { request, issue } = helpers(scene);
  const question = request(
    "question/ask",
    call("ask_question", "question-1", { questions: [{ question: "Color?", options: ["Red", "Blue"] }] }),
  );
  send("question/answer", {
    type: "control_response",
    id: rid(question.frame),
    result: {
      behavior: "allow",
      [desktopKeys.replyToolUseId]: "question-1",
      updatedInput: { answers: { "Color?": "Blue" } },
    },
  });
  const another = request(
    "question/other",
    call("ask_question", "question-2", { questions: [{ question: "Color?", options: ["Red", "Blue"] }] }),
  );
  send("question/wrong-call", {
    type: "control_response",
    id: rid(another.frame),
    result: {
      behavior: "allow",
      [desktopKeys.replyToolUseId]: "question-1",
      updatedInput: { answers: { "Color?": "Blue" } },
    },
  });
  send("question/wrong-answer", {
    type: "control_response",
    id: rid(another.frame),
    result: {
      behavior: "allow",
      [desktopKeys.replyToolUseId]: "question-2",
      updatedInput: { answers: { "Different?": "Blue" } },
    },
  });
  const expired = request("permission/expiring", call("read_file", "call-3"));
  client.start("permission/withdrawn");
  expired.gone.resolve();
  await expired.gone.promise;
  issue("permission/withdrawn-late", rid(expired.frame), { toolUseId: "call-3", behavior: "allow" });
}

export { permission, questions, review };
