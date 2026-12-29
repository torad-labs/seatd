import { elicitationPlanOf, questionCardOf } from "../../acp/acp-elicitation.policy.ts";
import {
  formatAskUserQuestionResult,
  parseElicitationBatchAnswer,
} from "../../acp/acp-elicitation-answers.policy.ts";
import { canonicalJsonOf, recordField } from "../../acp/acp-json.policy.ts";
import type { Command, Observe, RegisteredReview } from "../../stream/operation.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";

/** A root PreInvocation is a short-lived reply address. The caller holds all unsent text. */
const REPLY_WINDOW_MS = 250;
const DENIED = { decision: "deny", reason: "No current approval for this call." };

function singleQuestion(
  run: AgyHookRun,
): NonNullable<ReturnType<typeof elicitationPlanOf>>["batches"][number] | undefined {
  if (run.call?.name !== "ask_question") {
    return undefined;
  }
  const plan = elicitationPlanOf(run.call.id, run.call.input);
  if (plan?.batches.length === 1) {
    return plan.batches[0];
  }
  return undefined;
}

class DirectHooks {
  readonly replies = new Map<string, { readonly run: AgyHookRun; readonly review: boolean }>();
  readonly children = new Map<string, AgyHookRun>();
  review: RegisteredReview | undefined;
  cwd: string | undefined;
  readonly observe: Observe;
  opportunity: AgyHookRun | undefined;

  readonly uuid: () => string;
  constructor(observe: Observe, uuid: () => string = () => crypto.randomUUID()) {
    this.uuid = uuid;
    this.observe = observe;
  }

  take(run: AgyHookRun): void {
    const id = this.uuid();
    if (run.event === "PreToolUse") {
      this.ask(id, run);
    } else if (run.event === "Stop") {
      this.observe({ kind: "stopHook", id, scope: run.event });
      run.answer({ decision: "" });
    } else if (run.root !== run.conversation) {
      if (this.children.has(run.conversation)) {
        run.answer({});
        return;
      }
      this.children.set(run.conversation, run);
      const release = (): void => {
        if (this.children.get(run.conversation) === run) {
          this.children.delete(run.conversation);
          run.answer({});
        }
      };
      const timer = setTimeout(release, REPLY_WINDOW_MS);
      const expire = (): void => {
        clearTimeout(timer);
        if (this.children.get(run.conversation) === run) this.children.delete(run.conversation);
      };
      run.gone.then(expire, expire);
    } else if (this.opportunity === undefined) {
      this.opportunity = run;
      const release = (): void => {
        if (this.opportunity === run) {
          this.opportunity = undefined;
          run.answer({});
        }
      };
      const timer = setTimeout(release, REPLY_WINDOW_MS);
      const expire = (): void => {
        clearTimeout(timer);
        if (this.opportunity === run) {
          this.opportunity = undefined;
        }
      };
      run.gone.then(expire, expire);
      this.observe({ kind: "opportunity", id, scope: run.event });
    } else {
      run.answer({});
    }
  }

  stopChild(child: string): boolean {
    const address = this.children.get(child);
    if (!address || address.root === child) return false;
    this.children.delete(child);
    address.answer({ terminationBehavior: "terminate" });
    return true;
  }

  ask(id: string, run: AgyHookRun, checked = false): void {
    const { call } = run;
    if (call === undefined) {
      run.answer(DENIED);
      return;
    }
    const question = singleQuestion(run);
    if (call.name === "ask_question" && question === undefined) {
      run.answer(DENIED);
      return;
    }
    let card: ReturnType<typeof questionCardOf> | undefined;
    if (question !== undefined) {
      card = questionCardOf(question);
    }
    const check = this.review;
    const review = !checked && check !== undefined && (check.matcher === "*" || check.matcher === call.name);
    if (review && this.cwd === undefined) {
      run.answer(DENIED);
      return;
    }
    this.replies.set(id, { run, review });
    const expire = (): void => {
      if (this.replies.delete(id)) {
        this.observe({ kind: "withdrawn", id });
      }
    };
    run.gone.then(expire, expire);
    if (review && check && this.cwd !== undefined) {
      this.observe({
        kind: "review",
        id,
        callback: check.callback,
        name: call.name,
        input: call.input,
        call: call.id,
        cwd: this.cwd,
        ...(run.root !== run.conversation && { child: run.conversation }),
      });
      return;
    }
    this.observe({
      kind: "ask",
      id,
      call: call.id,
      name: card?.name ?? call.name,
      input: card?.input ?? call.input,
      ...(run.conversation !== run.root && { child: run.conversation }),
    });
  }

  answer(command: Extract<Command, { kind: "decision" | "cancel" | "hostReply" }>): "expired" | "answered" {
    const address = this.replies.get(command.id);
    const run = address?.run;
    if (
      run === undefined ||
      (command.kind === "decision" && command.call !== undefined && run.call?.id !== command.call)
    ) {
      return "expired";
    }
    if (command.kind === "hostReply" && !address?.review) return "expired";
    this.replies.delete(command.id);
    if (address?.review) {
      if (command.kind !== "hostReply") {
        run.answer(DENIED);
        return "answered";
      }
      const body = command.result,
        details = recordField(body, "hookSpecificOutput");
      if (
        body.continue === false ||
        body.decision === "block" ||
        body.async === true ||
        details?.updatedInput !== undefined ||
        details?.permissionDecision === "deny" ||
        (details?.hookEventName !== undefined && details.hookEventName !== "PreToolUse")
      ) {
        run.answer(DENIED);
      } else {
        // A host check never substitutes for approval of the original native tool call.
        this.ask(this.uuid(), run, true);
      }
      return "answered";
    }
    const batch = singleQuestion(run);
    if (command.kind === "decision" && command.verdict === "answer" && batch !== undefined) {
      const result = parseElicitationBatchAnswer(batch, command.answer);
      if (result.isComplete) {
        run.answer({ decision: "deny", reason: formatAskUserQuestionResult(result.summaries) });
      } else {
        run.answer(DENIED);
      }
    } else if (
      command.kind === "decision" &&
      command.verdict === "answer" &&
      batch === undefined &&
      command.answer &&
      run.call &&
      canonicalJsonOf(command.answer) === canonicalJsonOf(run.call.input)
    ) {
      run.answer({ decision: "allow" });
    } else if (command.kind === "decision" && command.verdict === "allow" && batch === undefined) {
      run.answer({ decision: "allow" });
    } else {
      run.answer(DENIED);
    }
    return "answered";
  }

  interrupt(): "answered" | "unavailable" {
    const hook = this.opportunity;
    if (hook === undefined) {
      return "unavailable";
    }
    this.opportunity = undefined;
    hook.answer({ terminationBehavior: "terminate" });
    return "answered";
  }

  steer(parts: readonly string[]): "answered" | "unavailable" {
    const hook = this.opportunity;
    if (hook === undefined) {
      return "unavailable";
    }
    this.opportunity = undefined;
    hook.answer({ injectSteps: [{ userMessage: parts.join("") }] });
    return "answered";
  }

  close(): void {
    this.opportunity?.answer({});
    this.opportunity = undefined;
    for (const address of this.children.values()) address.answer({});
    this.children.clear();
    this.review = undefined;
    this.cwd = undefined;
    for (const { run } of this.replies.values()) {
      run.answer(DENIED);
    }
    this.replies.clear();
  }
}

export { DirectHooks };
