import { questionCardOf } from "../../acp/acp-elicitation.policy.ts";
import type { AnsweredQuestionSummary } from "../../acp/acp-elicitation.types.ts";
import {
  formatAskUserQuestionResult,
  parseElicitationBatchAnswer,
} from "../../acp/acp-elicitation-answers.policy.ts";
import { matcherTakes } from "../../acp/acp-hook-settings.policy.ts";
import { recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { CallbackIssue, PromptReview, RegisteredReview } from "../../stream/operation.types.ts";
import { failureMessage } from "../../stream/operation-failure.policy.ts";
import { cancelledBy, questions, reviewVerdict } from "./agy-direct-approval.policy.ts";
import type { Answer, CallVerdict, HookRoutes, ReplyAddress } from "./agy-direct-hook.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";

/** Each card after a call's first is asked as a call of its own. */
function cardCall(id: string, card: number): string {
  if (card === 0) {
    return id;
  }
  return `${id}-${card + 1}`;
}

/** The one AGY started that makes the call, when it is not the chat itself. */
function childOf({ root, conversation }: AgyHookRun): { child?: string } {
  if (root === conversation) {
    return {};
  }
  return { child: conversation };
}

function deliverQuestion(
  hooks: HookRoutes,
  id: string,
  run: AgyHookRun,
  {
    index = 0,
    card = 0,
    summaries = [],
    verdict = "allow",
  }: {
    index?: number;
    card?: number;
    summaries?: readonly AnsweredQuestionSummary[];
    verdict?: CallVerdict;
  } = {},
): void {
  const { call } = run;
  if (!call) {
    hooks.incomplete(id, run, "review_missing");
    return;
  }
  const batch = questions(run)?.[card];
  if (call.name === "ask_question" && !batch) {
    hooks.incomplete(id, run, "malformed_question");
    return;
  }
  const check = matchingReview(hooks, call.name, index, card);
  const { cwd } = hooks;
  if (check && !(cwd !== undefined && cwd !== "")) {
    hooks.incomplete(id, run, "review_missing");
    return;
  }
  if (!(check || batch)) {
    // Whether anyone is asked about the call is AGY's to say, and AGY asks on its own screen.
    run.answer({ decision: verdict });
    return;
  }
  const use = cardCall(call.id, card);
  hooks.replies.set(id, {
    run,
    hasReview: Boolean(check),
    next: index + 1,
    verdict,
    call: use,
    card,
    summaries,
  });
  watchReply(hooks, run, id);
  const child = childOf(run);
  if (check && cwd !== undefined && cwd !== "") {
    hooks.observe({
      kind: "review",
      id,
      callback: check.callback,
      name: call.name,
      input: call.input,
      call: use,
      cwd,
      ...child,
    });
    return;
  }
  const q = batch && questionCardOf(batch);
  hooks.observe({
    kind: "ask",
    id,
    call: use,
    name: q?.name ?? call.name,
    input: q?.input ?? call.input,
    ...child,
  });
}
function matchingReview(
  hooks: HookRoutes,
  name: string,
  index: number,
  card: number,
): RegisteredReview | undefined {
  if (card !== 0) {
    return;
  }
  return hooks.checks.filter((entry) => matcherTakes(entry.matcher, name))[index];
}
function watchReply(hooks: HookRoutes, run: AgyHookRun, id: string): void {
  const expire = (): void => {
    if (hooks.replies.delete(id)) {
      hooks.tasks.retireLaunch(run);
      hooks.observe({ kind: "withdrawn", id });
    }
  };
  run.gone.then(expire, expire);
}
/** Of several reviews of one call, one that wants the person asked is not outdone by another that allows it. */
function verdictAfter(previous: CallVerdict, result: JsonRecord): CallVerdict {
  const said = recordField(result, "hookSpecificOutput")?.permissionDecision;
  if (previous === "force_ask" || said === "ask") {
    return "force_ask";
  }
  if (said === "allow" || result.decision === "approve") {
    return "auto_approve";
  }
  return previous;
}
/** Why Desktop's review refused the call, in its own words. */
function refusalOf(result: JsonRecord): string | undefined {
  const words = [
    stringField(recordField(result, "hookSpecificOutput"), "permissionDecisionReason"),
    stringField(result, "reason"),
    stringField(result, "stopReason"),
  ];
  return words.find((text) => text !== undefined && text.trim() !== "");
}
function answerReview(hooks: HookRoutes, command: Answer, address: ReplyAddress): void {
  const { id } = command;
  const { run } = address;
  if (command.kind !== "hostReply") {
    hooks.incomplete(id, run, cancelledBy(command));
    return;
  }
  const { result } = command;
  const edits = recordField(result, "hookSpecificOutput")?.updatedPermissions;
  if (edits !== undefined && (!Array.isArray(edits) || edits.length > 0)) {
    hooks.observe({ kind: "callbackIssue", id, reason: "updatedPermissions" });
  }
  const outcome = reviewVerdict(result, "PreToolUse", run.call?.input);
  if (outcome === "approved") {
    const verdict = verdictAfter(address.verdict, result);
    deliverQuestion(hooks, hooks.uuid(), run, { index: address.next, verdict });
  } else if (outcome === "review_blocked") {
    hooks.incomplete(id, run, outcome, refusalOf(result));
  } else {
    hooks.incomplete(id, run, outcome);
  }
}
function answerPrompt(
  hooks: HookRoutes,
  command: Answer,
  pending: (verdict: PromptReview) => void,
): "answered" | "expired" {
  const { id } = command;
  if (command.kind === "decision") {
    return "expired";
  }
  hooks.awaiting.delete(id);
  let body: JsonRecord | undefined;
  if (command.kind === "hostReply") {
    body = command.result;
  } else {
    body = undefined;
  }
  let outcome: PromptReview | "updatedInput";
  if (body) {
    outcome = reviewVerdict(body, "UserPromptSubmit");
  } else {
    outcome = cancelledBy(command);
  }
  // PreInvocation has no Desktop prompt id. Adding this to launch
  // instructions could leak it to another prompt after cancellation.
  if (
    outcome === "approved" &&
    (stringField(recordField(body, "hookSpecificOutput"), "additionalContext") ?? "") !== ""
  ) {
    hooks.observe({ kind: "callbackIssue", id, reason: "additionalContext" });
  }
  if (outcome !== "approved") {
    hooks.observe({ kind: "callbackIssue", id, reason: outcome });
  }
  let selectedValue: PromptReview;
  if (outcome === "updatedInput") {
    selectedValue = "review_invalid";
  } else {
    selectedValue = outcome;
  }
  pending(selectedValue);
  return "answered";
}
function answerCards(hooks: HookRoutes, address: ReplyAddress, command: Answer): void {
  const { run, card, summaries } = address;
  const batches = questions(run);
  const batch = batches?.[card];
  const { id } = command;
  if (!(batch && batches)) {
    return;
  }
  // The same native hook owns all cards. Carry only the answers required
  // by its one response. Partial answers never become synthetic choices.
  const allowed = command.kind === "decision" && command.verdict !== "deny";
  let answer: JsonRecord | undefined;
  if (command.kind === "decision" && allowed) {
    ({ answer } = command);
  }
  const result = parseElicitationBatchAnswer(batch, answer);
  const received = [...summaries, ...result.summaries];
  if (allowed && batches[card + 1]) {
    deliverQuestion(hooks, hooks.uuid(), run, { card: card + 1, summaries: received });
    return;
  }
  const complete = received.length === batches.reduce((n, b) => n + b.questions.length, 0);
  let reason: CallbackIssue;
  if (allowed) {
    reason = "partial_answer";
  } else if (command.kind === "decision") {
    reason = "review_blocked";
  } else {
    reason = cancelledBy(command);
  }
  if (!complete) {
    hooks.observe({ kind: "callbackIssue", id, reason });
  }
  if (complete && allowed) {
    run.answer({ decision: "answer", reason: formatAskUserQuestionResult(received) });
    return;
  }
  run.answer({ decision: "deny", reason: cardSummary(received, reason) });
}
function cardSummary(received: AnsweredQuestionSummary[], reason: CallbackIssue): string {
  let message = failureMessage(reason);
  if (received.length > 0) {
    message += ` Answers received: ${JSON.stringify(received.map(({ question, answer: response }) => ({ question, answer: response })))}`;
  }
  return message;
}

export { answerCards, answerPrompt, answerReview, deliverQuestion };
