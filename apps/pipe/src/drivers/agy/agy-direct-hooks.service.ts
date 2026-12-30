import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type {
  CallbackIssue,
  Command,
  Observe,
  PromptReview,
  RegisteredReview,
} from "../../stream/operation.types.ts";
import { failureMessage } from "../../stream/operation-failure.policy.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { permissionEdits } from "./agy-direct-approval.policy.ts";
import type { Answer, ReplyAddress } from "./agy-direct-hook.types.ts";
import {
  childOpportunity,
  interrupt,
  observeStop,
  rootOpportunity,
  withInstructions,
} from "./agy-direct-invocation.service.ts";
import { answerPrompt, answerReview, deliverQuestion, resolveDecision } from "./agy-direct-review.service.ts";
import { DirectTasks } from "./agy-direct-tasks.service.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { steerAtOpenHook } from "./agy-steer-transfer.service.ts";

class DirectHooks {
  disconnected: boolean;
  readonly replies = new Map<string, ReplyAddress>();
  readonly children = new Map<string, AgyHookRun>();
  review: RegisteredReview | undefined;
  checks: RegisteredReview[] = [];
  promptChecks: string[] = [];
  instructions = "";
  omitted: string[] | undefined;
  readonly awaiting = new Map<string, (value: PromptReview) => void>();
  configure(settings: Extract<Command, { kind: "open" }>["desktop"]): void {
    this.checks = settings?.reviews ?? [];
    this.instructions = settings?.instructions ?? "";
    this.promptChecks = settings?.prompts ?? [];
    this.omitted = settings?.omitted;
  }
  withdrawReview(reason: "review_cancelled" | "review_disconnected" = "review_cancelled"): void {
    // The print writer holds at most one handoff. On close release every
    // callback address. Never expire a host decision on a local timer.
    for (const [id, resolve] of this.awaiting) {
      this.awaiting.delete(id);
      this.observe({ kind: "withdrawn", id });
      if (reason === "review_disconnected") {
        this.observe({ kind: "callbackIssue", id, reason });
      }
      resolve(reason);
    }
  }
  reviewPrompt(prompt: string, cancelled: () => boolean = () => false): Promise<PromptReview> | undefined {
    if (this.disconnected) {
      return Promise.resolve("review_disconnected");
    }
    if (this.promptChecks.length === 0) {
      return;
    }
    const { cwd } = this;
    if (!(cwd !== undefined && cwd !== "")) {
      return Promise.resolve("review_missing");
    }
    return this.promptChecks.reduce<Promise<PromptReview>>(async (previous, callback) => {
      const verdict = await previous;
      if (verdict !== "approved") {
        return verdict;
      }
      if (cancelled()) {
        return "review_cancelled";
      }
      if (this.cwd !== cwd) {
        return "review_disconnected";
      }
      const id = this.uuid();
      const reply = Promise.withResolvers<PromptReview>();
      this.awaiting.set(id, reply.resolve);
      try {
        this.observe({ kind: "promptReview", callback, id, prompt, cwd });
        return await reply.promise;
      } finally {
        this.awaiting.delete(id);
      }
    }, Promise.resolve("approved"));
  }
  cwd: string | undefined;
  readonly observe: Observe;
  opportunity: AgyHookRun | undefined;

  stopRequest:
    | {
        readonly requests: Map<string, string[]>;
        readonly root: string;
        hasAnswered: boolean;
        hasCooperativeEvidence?: boolean;
      }
    | undefined;
  readonly tasks: DirectTasks;
  readonly uuid: () => string;
  constructor(observe: Observe, uuid: () => string = () => crypto.randomUUID()) {
    this.disconnected = false;
    this.uuid = uuid;
    this.observe = observe;
    this.tasks = new DirectTasks(observe);
  }

  take(native: AgyHookRun): void {
    if (this.disconnected) {
      let selectedReply: { decision?: "deny"; reason?: string };
      if (native.event === "PreToolUse") {
        selectedReply = { decision: "deny", reason: failureMessage("review_disconnected") };
      } else {
        selectedReply = {};
      }
      native.answer(selectedReply);
      return;
    }

    const run = withInstructions(this, native);
    if (this.tasks.hook(run)) {
      return;
    }
    const id = this.uuid();
    if (run.event === "PreToolUse") {
      if (
        this.stopRequest?.root === run.root &&
        run.conversation === run.root &&
        !this.stopRequest.hasAnswered
      ) {
        this.tasks.retireLaunch(run);
        run.answer({ decision: "deny", reason: "The caller requested a stop on this turn." });
        return;
      }
      deliverQuestion(this, id, run);
    } else if (run.event === "Stop") {
      observeStop(this, run, id);
    } else if (run.root === run.conversation) {
      rootOpportunity(this, run, id);
    } else {
      childOpportunity(this, run);
    }
  }
  incomplete(id: string, run: AgyHookRun, reason: CallbackIssue): void {
    this.tasks.retireLaunch(run);
    this.observe({ kind: "callbackIssue", id, reason });
    // PreToolUse has no translation-error variant. Prevent execution of
    // an unapproved call and say precisely which part of the exchange failed.
    run.answer({ decision: "deny", reason: failureMessage(reason) });
  }

  answer(command: Answer): "expired" | "answered" {
    const { id } = command;
    const pending = this.awaiting.get(id);
    if (pending) {
      return answerPrompt(this, command, pending);
    }
    const address = this.replies.get(id);
    if (
      !address ||
      (command.kind === "decision" &&
        (address.hasReview || (command.call !== undefined && command.call !== address.call))) ||
      (command.kind === "hostReply" && !address.hasReview)
    ) {
      return "expired";
    }
    this.replies.delete(id);
    if (address.hasReview) {
      answerReview(this, command, address);
      return "answered";
    }
    permissionEdits(command, this.observe);
    resolveDecision(this, address, command);
    return "answered";
  }
  interrupt(id: string, root?: string, omitted: string[] = []): "transferring" | "unavailable" {
    return interrupt(this, id, root, omitted);
  }
  settleStop(isInterrupted: boolean, isSuccess = false): void {
    const target = this.stopRequest;
    this.stopRequest = undefined;
    if (target === undefined) {
      return;
    }
    // The print hook can terminate the current invocation. It has no
    // cancellation list or wake registry. Never claim those were cleared.
    for (const [id, omitted] of target.requests) {
      let partial: JsonRecord;
      if (omitted.length > 0) {
        partial = { [wireNames.seatdUnavailable]: omitted };
      } else {
        partial = {};
      }
      if (isInterrupted && target.hasAnswered) {
        this.observe({ kind: "ack", id, facts: { ...partial, interrupted: true } });
      } else if (isSuccess && target.hasCooperativeEvidence === true) {
        this.observe({
          kind: "ack",
          id,
          facts: { ...partial, stopped: true, reason: "terminal_custom_hook" },
        });
      } else {
        this.observe({ kind: "unavailable", id, reason: "uncertain" });
      }
    }
  }

  steer(parts: readonly string[]): "answered" | "unavailable" {
    const hook = this.opportunity;
    if (hook === undefined) {
      return "unavailable";
    }
    this.opportunity = undefined;
    return steerAtOpenHook(hook, parts);
  }

  close(): void {
    if (this.disconnected) {
      return;
    }
    this.disconnected = true;
    this.tasks.close();
    this.settleStop(false);
    this.opportunity?.answer({});
    this.opportunity = undefined;
    for (const address of this.children.values()) {
      address.answer({});
    }
    this.children.clear();
    this.review = undefined;
    this.withdrawReview("review_disconnected");
    this.checks = [];
    this.promptChecks = [];
    this.instructions = "";
    this.cwd = undefined;
    for (const [id, { run }] of this.replies) {
      this.observe({ kind: "withdrawn", id });
      this.observe({ kind: "callbackIssue", id, reason: "review_disconnected" });
      run.answer({ decision: "deny", reason: failureMessage("review_disconnected") });
    }
    this.replies.clear();
  }
}

export { DirectHooks };
