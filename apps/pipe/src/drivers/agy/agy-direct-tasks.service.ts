import {
  arrayField,
  isJsonRecord,
  numberField,
  recordField,
  stringField,
} from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { subagentConversationIdFromText } from "../../acp/acp-subagent-transcript.policy.ts";
import type { Command, Dispatch, Observe } from "../../stream/operation.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";

import type { Address, Row, Termination } from "./agy-task-address.types.ts";

const STOP_CONFIRMATION_MS = 30_000;

/** Only live launch, hook and reply addresses. No replay or reconstruction from an earlier process. */
class DirectTasks {
  readonly observe: Observe;
  readonly launches = new Map<number, Row>();
  readonly children = new Map<string, Row>();
  readonly shell = new Map<string, Row>();
  readonly waiting = new Map<string, Termination>();
  readonly stopping = new Map<string, Set<string>>();
  witness?: (task: string, call: string) => boolean;
  constructor(observe: Observe) {
    this.observe = observe;
  }

  hook(run: AgyHookRun): boolean {
    if (run.root !== run.conversation) {
      return this.childHook(run);
    }
    if (run.event === "PreInvocation") {
      this.releasedCommands();
    }
    const { call, step, root } = run;
    if (
      run.event === "PreToolUse" &&
      call !== undefined &&
      step !== undefined &&
      (call.name === "run_command" || call.name === "invoke_subagent")
    ) {
      let category: Row["category"] = "agent";
      if (call.name === "run_command") {
        category = "command";
      }
      this.launches.set(step, { category, root, task: `${root}/task-${step}`, call: call.id });
    }
    return false;
  }
  retireLaunch(run: AgyHookRun): void {
    if (run.step === undefined || !run.call) {
      return;
    }
    const address = this.launches.get(run.step);
    if (address?.root === run.root && run.conversation === run.root && address.call === run.call.id) {
      this.launches.delete(run.step);
    }
  }
  running(index: number, root: string): void {
    const row = this.launches.get(index);
    if (row?.category !== "command" || row.root !== root) {
      return;
    }
    this.launches.delete(index);
    this.shell.set(row.task, row);
    this.observe({ ...row, id: row.task, kind: "taskStarted", description: "Background command" });
  }
  private releasedCommands(): void {
    // A later invocation with the command still outstanding and an independent launch witness.
    for (const [index, row] of this.launches) {
      if (row.category === "command" && this.witness?.(row.task, row.call) === true) {
        this.running(index, row.root);
      }
    }
  }
  step(detail: JsonRecord, root: string): void {
    const step = numberField(detail, "step_index");
    if (
      step === undefined ||
      !Number.isSafeInteger(step) ||
      step < 0 ||
      (detail.state !== "DONE" && detail.state !== "ERROR")
    ) {
      return;
    }
    const row = this.launches.get(step);
    if (row !== undefined && row.root === root) {
      this.launches.delete(step);
      if (row.category === "agent" && detail.step_type === "subagent" && detail.state === "DONE") {
        this.spawned(row, detail);
      }
    }
    if (detail.step_type === "tool" && detail.tool_name === "run_command") {
      const task = `${root}/task-${step}`;
      // An actual completion wins even if a process-stop response is still
      // in flight. Never hold or rewrite it based on the request.
      this.endCommand(task, detail.state === "ERROR");
    }
  }
  // Both native surfaces name the child. Transcript text is accepted only
  // inside the owner's completed result for the exact invoke_subagent call.
  childResult(root: string, result: JsonRecord): void {
    const step = numberField(result, "step_index");
    if (
      step === undefined ||
      result.type !== "GENERIC" ||
      result.source !== "MODEL" ||
      result.status !== "DONE" ||
      arrayField(result, "truncated_fields").includes("content")
    ) {
      return;
    }
    const parent = this.launches.get(step);
    if (parent?.category !== "agent" || parent.root !== root) {
      return;
    }
    const id = subagentConversationIdFromText(stringField(result, "content") ?? "");
    if (!(id !== undefined && id !== "") || id === root) {
      return;
    }
    this.launches.delete(step);
    this.identifyChild(parent, id, "Subagent");
  }
  private identifyChild(parent: Row, task: string, description: string): void {
    if (task && task !== parent.root && !this.children.has(task)) {
      const row = { ...parent, task };
      this.children.set(task, row);
      this.observe({ ...row, kind: "taskStarted", id: task, description });
    }
  }
  private spawned(parent: Row, detail: JsonRecord): void {
    for (const entry of arrayField(recordField(detail, "subagent_info"), "subagents").filter(isJsonRecord)) {
      const task = stringField(entry, "conversation_id");
      if (task !== undefined && task !== "") {
        this.identifyChild(parent, task, stringField(entry, "role") ?? "Subagent");
      }
    }
  }
  private childHook(run: AgyHookRun): boolean {
    const { conversation: task, root } = run;
    const row = this.children.get(task);
    const pending = this.waiting.get(task);
    if (row?.root !== root && pending?.root !== root) {
      return false;
    }
    if (pending !== undefined && !pending.hasAnswered && run.event === "PreInvocation") {
      this.terminate(run, pending);
      return true;
    }
    if (run.event === "Stop" && run.isIdle) {
      this.finishChild(run, row, pending);
    }
    return false;
  }
  private finishChild(run: AgyHookRun, row: Row | undefined, pending: Termination | undefined): void {
    const task = run.conversation;
    const stopped = pending?.hasAnswered === true && run.termination === "custom_hook";
    this.children.delete(task);
    if (pending !== undefined) {
      clearTimeout(pending.timer);
      this.waiting.delete(task);
      for (const id of pending.requests) {
        if (stopped) {
          this.observe({
            kind: "ack",
            id,
            facts: { stopped: true, reason: "terminal_custom_hook" },
          });
        } else {
          this.observe({ kind: "unavailable", id, reason: "uncertain" });
        }
      }
    }
    if (row !== undefined && (stopped || run.termination === "natural" || run.termination === "cancelled")) {
      let outcome: "completed" | "stopped" = "completed";
      if (stopped || run.termination === "cancelled") {
        outcome = "stopped";
      }
      this.observe({ ...row, id: task, kind: "taskEnded", outcome, description: `Subagent ${outcome}` });
    }
  }
  private terminate(hook: AgyHookRun, pending: Termination): void {
    pending.hasAnswered = true;
    hook.answer({ terminationBehavior: "terminate" });
    for (const id of pending.requests) {
      this.observe({ kind: "terminationSent", id });
    }
  }
  stopChild(
    command: Extract<Command, { kind: "stopTask" }>,
    hooks: Map<string, AgyHookRun>,
    replies: Map<string, Address>,
  ): Dispatch | undefined {
    const { target, id } = command;
    const hook = hooks.get(target);
    const sent = this.waiting.get(target);
    if (sent) {
      sent.requests.add(id);
      return "transferring";
    }
    const root = hook?.root ?? this.children.get(target)?.root;
    if (root === undefined || root === target) {
      return undefined;
    }
    const requests = new Set([id]);
    const timer = setTimeout((): void => {
      if (this.waiting.get(target)?.requests !== requests) {
        return;
      }
      this.waiting.delete(target);
      for (const key of requests) {
        this.observe({ kind: "unavailable", id: key, reason: "uncertain" });
      }
    }, STOP_CONFIRMATION_MS);
    const pending = { requests, root, timer, hasAnswered: false };
    this.waiting.set(target, pending);
    if (hook === undefined) {
      for (const [key, reply] of replies) {
        if (reply.run.conversation === target && target !== reply.run.root) {
          replies.delete(key);
          this.observe({ kind: "withdrawn", id: key });
          reply.run.answer({ decision: "deny", reason: "Task stop requested" });
        }
      }
    } else {
      hooks.delete(target);
      this.terminate(hook, pending);
    }
    return "transferring";
  }
  beginStop(target: string, id = target): boolean {
    const pending = this.stopping.get(target);
    if (pending) {
      pending.add(id);
      return false;
    }
    this.stopping.set(target, new Set([id]));
    return true;
  }
  settleShell(target: string, isStopped: boolean): void {
    this.stopping.delete(target);
    if (isStopped) {
      const row = this.shell.get(target);
      if (row !== undefined) {
        this.shell.delete(target);
        this.observe({
          ...row,
          id: target,
          kind: "taskEnded",
          outcome: "stopped",
          description: "Witnessed command group exited after Stop",
        });
      }
    }
  }
  private endCommand(target: string, isError: boolean): void {
    const row = this.shell.get(target);
    if (row !== undefined) {
      this.shell.delete(target);
      // A later process-level response can no longer establish the cause
      // of this observed completion. Retire only this exact stop exchange.
      const outstanding = this.stopping.get(target);
      this.stopping.delete(target);
      if (outstanding) {
        for (const id of outstanding) {
          this.observe({ kind: "unavailable", id, reason: "uncertain" });
        }
      }
      let outcome: "failed" | "completed" = "completed";
      if (isError) {
        outcome = "failed";
      }
      this.observe({ ...row, id: target, kind: "taskEnded", outcome, description: "Command step finished" });
    }
  }
  close(): void {
    for (const { timer, requests } of this.waiting.values()) {
      clearTimeout(timer);
      for (const id of requests) {
        this.observe({ kind: "unavailable", id, reason: "uncertain" });
      }
    }
    for (const requests of this.stopping.values()) {
      for (const id of requests) {
        this.observe({ kind: "unavailable", id, reason: "uncertain" });
      }
    }
    this.waiting.clear();
    this.children.clear();
    this.shell.clear();
    this.launches.clear();
    this.stopping.clear();
  }
}

export { DirectTasks };
