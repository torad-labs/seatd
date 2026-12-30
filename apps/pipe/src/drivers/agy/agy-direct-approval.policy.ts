import { elicitationPlanOf } from "../../acp/acp-elicitation.policy.ts";
import { canonicalJsonOf, isJsonRecord, recordField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Command, Observe } from "../../stream/operation.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";

function questions(
  run: AgyHookRun,
): NonNullable<ReturnType<typeof elicitationPlanOf>>["batches"] | undefined {
  const { call } = run;
  if (call?.name === "ask_question") {
    return elicitationPlanOf(call.id, call.input)?.batches;
  }
  return undefined;
}

// The individual call and any request to change future permissions are
// separate effects. Neither native approval channel writes host settings.
function permissionEdits(
  reply: Extract<Command, { kind: "decision" | "cancel" | "hostReply" }>,
  observe: Observe,
): void {
  if (reply.kind === "decision" && reply.updatedPermissions?.length) {
    observe({ kind: "callbackIssue", id: reply.id, reason: "updatedPermissions" });
  }
}
function cancelledBy(
  command: Extract<Command, { kind: "cancel" | "decision" | "hostReply" }>,
): "review_invalid" | "review_timeout" | "review_error" | "review_cancelled" {
  if (command.kind !== "cancel") {
    return "review_invalid";
  }
  if (command.error === "timeout") {
    return "review_timeout";
  }
  if (command.error) {
    return "review_error";
  }
  return "review_cancelled";
}
function invalidOutput(body: JsonRecord, meta: JsonRecord | undefined): boolean {
  return (
    (body.continue !== undefined && body.continue !== true) ||
    (body.async !== undefined && body.async !== false) ||
    (body.hookSpecificOutput !== undefined && !meta) ||
    (body.decision !== undefined && body.decision !== "approve") ||
    (meta?.permissionDecision !== undefined &&
      meta.permissionDecision !== "allow" &&
      meta.permissionDecision !== "ask")
  );
}
function reviewVerdict(
  body: JsonRecord,
  event: "UserPromptSubmit" | "PreToolUse",
  input?: JsonRecord,
): "review_invalid" | "approved" | "review_blocked" | "review_async" | "updatedInput" {
  // {} is a valid no-op hook result. An unrelated reply from another
  // callback channel is never permission to proceed.
  if (
    body.mcp_response !== undefined ||
    body.toolUseID !== undefined ||
    body.behavior !== undefined ||
    body.updatedPermissions !== undefined ||
    body.updatedInput !== undefined
  ) {
    return "review_invalid";
  }
  const meta = recordField(body, "hookSpecificOutput");
  if (meta?.hookEventName !== undefined && meta.hookEventName !== event) {
    return "review_invalid";
  }
  if (body.continue === false || body.decision === "block" || meta?.permissionDecision === "deny") {
    return "review_blocked";
  }
  if (body.async === true) {
    return "review_async";
  }
  if (invalidOutput(body, meta)) {
    return "review_invalid";
  }
  if (
    meta?.updatedInput !== undefined &&
    (!(input && isJsonRecord(meta.updatedInput)) ||
      canonicalJsonOf(meta.updatedInput) !== canonicalJsonOf(input))
  ) {
    return "updatedInput";
  }
  return "approved";
}

interface Address {
  readonly run: AgyHookRun;
  readonly hasReview: boolean;
}
function rootQuestion(replies: ReadonlyMap<string, Address>): [string, Address] | undefined {
  const waiting = [...replies].filter(
    ([, address]) =>
      address.run.root === address.run.conversation &&
      !address.hasReview &&
      address.run.call?.name === "ask_question",
  );
  const [first] = waiting;
  if (first === undefined || waiting.length !== 1) {
    return undefined;
  }
  return first;
}

export { cancelledBy, permissionEdits, questions, reviewVerdict, rootQuestion };
