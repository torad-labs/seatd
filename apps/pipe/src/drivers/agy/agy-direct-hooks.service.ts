import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type {
  CallbackIssue,
  Command,
  Observation,
  Observe,
  PromptReview,
  RegisteredReview,
} from "../../stream/operation.types.ts";
import { failureMessage } from "../../stream/operation-failure.policy.ts";
import type { ReturnedMessage } from "../../stream/operation-intents.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import type { Answer, ReplyAddress, StopReply } from "./agy-direct-hook.types.ts";
import { answerCards, answerPrompt, answerReview, deliverQuestion } from "./agy-direct-review.service.ts";
import { DirectTasks } from "./agy-direct-tasks.service.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { systemStepsOf } from "./agy-pipe-context.policy.ts";

/** What Desktop is told of a Stop, by AGY's screen: whether it stopped anything, and the messages it gave back. */
function stopAnswer(
  id: string,
  omitted: readonly string[],
  isInterrupted: boolean,
  back: readonly string[] = [],
): Observation {
  let facts: JsonRecord = { source: "native_notice", interrupted: isInterrupted };
  if (isInterrupted || back.length > 0) {
    facts = { ...facts, cancelled: [...back], [wireNames.stillQueued]: [] };
  }
  if (omitted.length > 0) {
    facts = { ...facts, [wireNames.seatdUnavailable]: [...omitted] };
  }
  return { kind: "ack", id, facts };
}

class DirectHooks {
  disconnected: boolean;
  readonly replies = new Map<string, ReplyAddress>();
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

    const stop = this.tasks.hook(native);
    const id = this.uuid();
    if (stop !== undefined) {
      native.answer(stop);
    } else if (native.event === "PreToolUse") {
      deliverQuestion(this, id, native);
    } else if (native.event === "Stop") {
      this.observe({
        kind: "stopHook",
        id,
        scope: native.event,
        termination: native.termination ?? "absent",
        isIdle: native.isIdle,
      });
      native.answer({ decision: "" });
    } else {
      native.answer(this.invocation(native));
    }
  }
  /** AGY begins a step. The chat's first is given what Desktop tells the model, once. */
  private invocation({ root, conversation }: AgyHookRun): JsonRecord {
    const { instructions } = this;
    if (root !== conversation || instructions === "") {
      return {};
    }
    this.instructions = "";
    return { injectSteps: systemStepsOf("Session instructions from Claude Desktop", instructions) };
  }
  incomplete(id: string, run: AgyHookRun, reason: CallbackIssue, said = failureMessage(reason)): void {
    this.tasks.retireLaunch(run);
    this.observe({ kind: "callbackIssue", id, reason });
    // PreToolUse has no translation-error variant. Prevent execution of
    // an unapproved call and say precisely which part of the exchange failed.
    run.answer({ decision: "deny", reason: said });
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
    answerCards(this, address, command);
    return "answered";
  }

  /** AGY runs no hook for its own cancel key, so its screen answers a Stop typed as that key. Its notice says it
   * stopped, with the messages it handed back. An idle editor with no notice says the key stopped nothing. */
  screenStop(back?: readonly string[]): ReturnedMessage[] {
    const messages: ReturnedMessage[] = [];
    for (const [id, { omitted, returned }] of this.stopReplies) {
      this.stopReplies.delete(id);
      const ids = [...(back ?? []), ...returned.map((message) => message.id)];
      this.observe(stopAnswer(id, omitted, back !== undefined, ids));
      messages.push(...returned);
    }
    return messages;
  }

  close(): void {
    if (this.disconnected) {
      return;
    }
    this.disconnected = true;
    this.tasks.close();
    for (const [id, { returned }] of this.stopReplies) {
      this.observe({ kind: "unavailable", id, reason: "uncertain" });
      for (const message of returned) {
        this.observe({ kind: "lost", id: message.id });
      }
    }
    this.stopReplies.clear();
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

export { DirectHooks, stopAnswer };
