import {
  arrayField,
  isJsonRecord,
  numberField,
  recordField,
  stringField,
} from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { subagentConversationIdFromText } from "../../acp/acp-subagent-transcript.policy.ts";
import type { Command, Observe } from "../../stream/operation.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import type { Row } from "./agy-task-address.types.ts";
import { terminalHook } from "./agy-terminal-end.policy.ts";

type Outcome = "completed" | "failed" | "stopped";
/** Only live launch, hook and reply addresses. No replay or reconstruction from an earlier process. */
class DirectTasks {
  readonly observe: Observe;
  readonly launches = new Map<number, Row>();
  readonly children = new Map<string, Row>();
  readonly shell = new Map<string, Row>();
  /** Requests to stop an agent, by that agent. AGY ends one only as the answer to its own next hook. */
  readonly stops = new Map<string, readonly string[]>();
  /** The step at which AGY records that a call of an agent was refused, by that agent, until it has. */
  readonly refusals = new Map<string, number>();
  constructor(observe: Observe) {
    this.observe = observe;
  }

  /** What a hook tells of the work it is for, and its answer when that work is to stop. */
  hook(run: AgyHookRun): JsonRecord | undefined {
    if (run.root !== run.conversation) {
      return this.childHook(run);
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
  private childHook(run: AgyHookRun): JsonRecord | undefined {
    const row = this.children.get(run.conversation);
    if (row?.root !== run.root) {
      return undefined;
    }
    // An agent that goes on was not ended by a no.
    this.refusals.delete(run.conversation);
    if (terminalHook(run)) {
      this.finishChild(run, row);
      return undefined;
    }
    const requests = this.stops.get(run.conversation);
    if (requests === undefined || run.event === "Stop") {
      return undefined;
    }
    if (run.event === "PreToolUse") {
      return { decision: "deny", reason: "This agent was stopped." };
    }
    for (const id of requests) {
      this.observe({ kind: "terminationSent", id });
    }
    return { terminationBehavior: "terminate" };
  }
  private finishChild(run: AgyHookRun, row: Row): void {
    let outcome: Outcome = "completed";
    if (run.termination === "failed") {
      outcome = "failed";
    } else if (run.termination === "cancelled" || run.termination === "custom_hook") {
      outcome = "stopped";
    }
    this.endChild(run.conversation, row, outcome);
  }
  /** AGY recorded the no to a call of this agent's, which ends the agent with no hook. */
  refusedChild(task: string): void {
    this.refusals.delete(task);
    const row = this.children.get(task);
    if (row !== undefined) {
      this.endChild(task, row, "stopped");
    }
  }
  private endChild(task: string, row: Row, outcome: Outcome): void {
    this.children.delete(task);
    for (const id of this.stops.get(task) ?? []) {
      this.observe({ kind: "ack", id, facts: { stopped: outcome === "stopped" } });
    }
    this.stops.delete(task);
    this.observe({ ...row, id: task, kind: "taskEnded", outcome, description: `Subagent ${outcome}` });
  }
  stopChild({ target, id }: Extract<Command, { kind: "stopTask" }>): "transferring" | undefined {
    if (!this.children.has(target)) {
      return undefined;
    }
    this.stops.set(target, [...(this.stops.get(target) ?? []), id]);
    return "transferring";
  }
  /** The command's processes are gone, seen from here. AGY tells of it later, to a row that has ended. */
  stoppedCommand(target: string): void {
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
  private endCommand(target: string, isError: boolean): void {
    const row = this.shell.get(target);
    if (row !== undefined) {
      this.shell.delete(target);
      let outcome: "failed" | "completed" = "completed";
      if (isError) {
        outcome = "failed";
      }
      this.observe({ ...row, id: target, kind: "taskEnded", outcome, description: "Command step finished" });
    }
  }
  close(): void {
    for (const id of Array.from(this.stops.values()).flat()) {
      this.observe({ kind: "unavailable", id, reason: "uncertain" });
    }
    this.stops.clear();
    this.refusals.clear();
    this.children.clear();
    this.shell.clear();
    this.launches.clear();
  }
}

export { DirectTasks };
