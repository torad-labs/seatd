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
import type { Answer, ReplyAddress, StopReply } from "./agy-direct-hook.types.ts";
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
import { terminalHook } from "./agy-terminal-end.policy.ts";

class DirectHooks {
  disconnected: boolean;
  readonly replies = new Map<string, ReplyAddress>();
  readonly children = new Map<string, AgyHookRun>();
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
  /** What is answered of a call with nobody asked. */
  unasked: ((run: AgyHookRun) => JsonRecord | undefined) | undefined;
  readonly observe: Observe;
  opportunity: AgyHookRun | undefined;

  readonly stopReplies = new Map<string, StopReply>();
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
    this.tasks.hook(run);
    const id = this.uuid();
    if (run.event === "PreToolUse") {
      deliverQuestion(this, id, run);
    } else if (run.event === "Stop") {
      observeStop(this, run, id);
      this.closeHook(run);
    } else if (run.root === run.conversation) {
      // A new invocation is never a destination for an older interrupt answered to a hook of this conversation.
      // A Stop typed as AGY's key is addressed to no hook: AGY's screen answers it.
      this.settleStop(false, false, run);
      rootOpportunity(this, run, id);
    } else {
      childOpportunity(this, run);
    }
  }
  private closeHook(run: AgyHookRun): void {
    if (!terminalHook(run)) {
      return;
    }
    if (run.root === run.conversation) {
      const current = this.opportunity;
      if (
        current &&
        current.root === run.root &&
        (current.step === undefined || run.step === undefined || current.step <= run.step)
      ) {
        this.opportunity = undefined;
        current.answer({});
      }
      this.settleStop(run.termination === "cancelled", run.termination === "custom_hook", run);
    } else {
      const child = this.children.get(run.conversation);
      if (child?.root === run.root) {
        this.children.delete(run.conversation);
        child.answer({});
      }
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
  settleStop(isInterrupted: boolean, cooperative = false, owner?: AgyHookRun): void {
    this.stopReplies.forEach(({ root, step, omitted }, id) => {
      if (
        owner &&
        (owner.root !== root || (owner.step !== undefined && step !== undefined && owner.step < step))
      ) {
        return;
      }
      this.stopReplies.delete(id);
      let partial: JsonRecord;
      if (omitted.length > 0) {
        partial = { [wireNames.seatdUnavailable]: [...omitted] };
      } else {
        partial = {};
      }
      if (isInterrupted) {
        this.observe({ kind: "ack", id, facts: { ...partial, interrupted: true } });
      } else if (cooperative && owner !== undefined) {
        this.observe({
          kind: "ack",
          id,
          facts: { ...partial, stopped: true, reason: "terminal_custom_hook" },
        });
      } else {
        this.observe({ kind: "unavailable", id, reason: "uncertain" });
      }
    });
  }

  /** AGY runs no hook for its own cancel key, so its screen answers a Stop typed as that key. Its notice says
   * it stopped: every Stop still waiting is answered, with the messages AGY handed back. An idle editor with no
   * notice says the key stopped nothing; a Stop answered to a hook still waits for that hook. */
  screenStop(back?: readonly string[]): void {
    this.stopReplies.forEach(({ root, omitted }, id) => {
      if (back === undefined && root !== "") {
        return;
      }
      this.stopReplies.delete(id);
      if (back === undefined) {
        this.observe({ kind: "unavailable", id, reason: "uncertain" });
        return;
      }
      let facts: JsonRecord = {
        source: "native_notice",
        interrupted: true,
        cancelled: [...back],
        [wireNames.stillQueued]: [],
      };
      if (omitted.length > 0) {
        facts = { ...facts, [wireNames.seatdUnavailable]: [...omitted] };
      }
      this.observe({ kind: "ack", id, facts });
    });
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
