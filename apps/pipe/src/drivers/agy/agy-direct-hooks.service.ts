import { questionCardOf } from "../../acp/acp-elicitation.policy.ts";
import {
  formatAskUserQuestionResult,
  parseElicitationBatchAnswer,
} from "../../acp/acp-elicitation-answers.policy.ts";
import { canonicalJsonOf } from "../../acp/acp-json.policy.ts";
import type { Command, Observe, RegisteredReview } from "../../stream/operation.types.ts";
import { permitsReview, rootQuestion, singleQuestion } from "./agy-direct-approval.policy.ts";
import { DirectTasks } from "./agy-direct-tasks.service.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { SteerTransfer } from "./agy-steer-transfer.service.ts";

/** A root PreInvocation is a short-lived reply address. The caller holds all unsent text. */
const REPLY_WINDOW_MS = 250;
const DENIED = { decision: "deny", reason: "No current approval for this call." };

class DirectHooks {
  readonly replies = new Map<string, { readonly run: AgyHookRun; readonly hasReview: boolean }>();
  readonly children = new Map<string, AgyHookRun>();
  review: RegisteredReview | undefined;
  cwd: string | undefined;
  readonly observe: Observe;
  opportunity: AgyHookRun | undefined;

  private stopRequest:
    | { readonly id: string; readonly root: string; hasAnswered: boolean; hasCooperativeEvidence?: boolean }
    | undefined;
  readonly tasks: DirectTasks;
  readonly transfer: SteerTransfer;
  readonly uuid: () => string;
  constructor(observe: Observe, uuid: () => string = () => crypto.randomUUID()) {
    this.uuid = uuid;
    this.observe = observe;
    this.transfer = new SteerTransfer(observe);
    this.tasks = new DirectTasks(observe);
  }

  take(run: AgyHookRun): void {
    if (this.tasks.hook(run)) {
      return;
    }
    const id = this.uuid();
    if (run.event === "PreToolUse") {
      this.ask(id, run);
    } else if (run.event === "Stop") {
      const termination = run.termination ?? "absent";
      const stop = this.stopRequest;
      if (
        stop?.hasAnswered === true &&
        run.root === run.conversation &&
        stop.root === run.root &&
        termination === "custom_hook"
      ) {
        stop.hasCooperativeEvidence = true;
      }
      this.observe({ kind: "stopHook", id, scope: run.event, termination });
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
        if (this.children.get(run.conversation) === run) {
          this.children.delete(run.conversation);
        }
      };
      run.gone.then(expire, expire);
    } else if (this.stopRequest?.root === run.root && !this.stopRequest.hasAnswered) {
      this.stopRequest.hasAnswered = true;
      run.answer({ terminationBehavior: "terminate" });
      this.observe({ kind: "terminationSent", id: this.stopRequest.id });
    } else if (this.transfer.handoff(run)) {
      // Root hook already answered exactly once by the transfer.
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
    this.replies.set(id, { run, hasReview: review });
    const expire = (): void => {
      if (this.replies.delete(id)) {
        this.transfer.release(id, false);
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
    if (question !== undefined) {
      this.transfer.attach(id, run);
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
    if (command.kind === "hostReply" && address?.hasReview !== true) {
      return "expired";
    }
    this.replies.delete(command.id);
    if (address?.hasReview === true) {
      if (command.kind !== "hostReply") {
        run.answer(DENIED);
        return "answered";
      }
      if (permitsReview(command.result)) {
        // A host check never substitutes for approval of the original native tool call.
        this.ask(this.uuid(), run, true);
      } else {
        run.answer(DENIED);
      }
      return "answered";
    }
    this.resolveDecision(run, command);
    return "answered";
  }
  private resolveDecision(
    run: AgyHookRun,
    command: Extract<Command, { kind: "cancel" | "hostReply" | "decision" }>,
  ): void {
    const batch = singleQuestion(run);
    if (batch !== undefined && (command.kind !== "decision" || command.verdict !== "answer")) {
      this.transfer.release(command.id, false);
    }
    if (command.kind === "decision" && command.verdict === "answer" && batch !== undefined) {
      const result = parseElicitationBatchAnswer(batch, command.answer);
      this.transfer.release(command.id, result.isComplete);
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
  }

  interrupt(id: string): "transferring" | "unavailable" {
    if (this.stopRequest !== undefined) {
      return "unavailable";
    }
    const hook = this.opportunity;
    if (hook !== undefined) {
      this.opportunity = undefined;
      this.transfer.abort();
      this.stopRequest = { id, root: hook.root, hasAnswered: true };
      hook.answer({ terminationBehavior: "terminate" });
      this.observe({ kind: "terminationSent", id });
      return "transferring";
    }
    const single = rootQuestion(this.replies);
    if (!single) {
      return "unavailable";
    }
    const [request, { run }] = single;
    this.stopRequest = { id, root: run.root, hasAnswered: false };
    this.transfer.abort();
    this.replies.delete(request);
    this.observe({ kind: "withdrawn", id: request });
    run.answer(DENIED);
    return "transferring";
  }

  settleStop(isInterrupted: boolean, isSuccess = false): void {
    const target = this.stopRequest;
    this.stopRequest = undefined;
    if (target === undefined) {
      return;
    }
    if (isInterrupted && target.hasAnswered) {
      this.observe({ kind: "ack", id: target.id, facts: { interrupted: true } });
      return;
    }
    if (isSuccess && target.hasCooperativeEvidence === true) {
      this.observe({ kind: "ack", id: target.id, facts: { stopped: true, reason: "terminal_custom_hook" } });
      return;
    }
    this.observe({ kind: "unavailable", id: target.id, reason: "uncertain" });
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
    this.tasks.close();
    this.settleStop(false);
    this.transfer.abort();
    this.opportunity?.answer({});
    this.opportunity = undefined;
    for (const address of this.children.values()) {
      address.answer({});
    }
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
