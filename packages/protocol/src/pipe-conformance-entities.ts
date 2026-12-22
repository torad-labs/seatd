import type { CoreFact } from "./pipe-interfaces.types.ts";

type OpenPrompt = Extract<CoreFact, { name: "promptOpened" }>;
type TaskStart = Extract<CoreFact, { name: "taskStarted" }>;
function authoritative(fact: CoreFact): boolean {
  return fact.evidence === "protocol" || fact.evidence === "process";
}
function checkAnswer(open: OpenPrompt, fact: Extract<CoreFact, { name: "promptSettled" }>): void {
  const a = open.payload;
  const b = fact.payload;
  if (!fact.parents.includes(open.id) || a.native !== b.native || a.kind !== b.kind || a.call !== b.call) {
    throw new Error("answer for different request or call");
  }
  if (b.outcome === "lost" || b.outcome === "withdrawn") {
    if (b.actor !== undefined || b.capability !== undefined) {
      throw new Error("withdrawal carries answer");
    }
    return;
  }
  if ((a.kind === "question") !== (b.outcome === "answered")) {
    throw new Error("wrong question or permission path");
  }
  if (fact.evidence !== "protocol" || open.evidence !== "protocol") {
    throw new Error("prompt lacks protocol authority");
  }
  if (
    b.actor !== a.owner &&
    (a.delegate === undefined || b.actor !== a.delegate || b.capability !== a.capability)
  ) {
    throw new Error("unauthorized prompt answer");
  }
}
class Entities {
  readonly prompts: Map<string, OpenPrompt> = new Map<string, OpenPrompt>();
  readonly seen: Set<string> = new Set<string>();
  readonly lost: Set<string> = new Set<string>();
  readonly unverified: Map<string, TaskStart> = new Map<string, TaskStart>();
  get hasSurvivor(): boolean {
    return this.lost.size > 0 || this.tasks.size > 0 || this.unverified.size > 0;
  }
  readonly tasks: Map<string, TaskStart> = new Map<string, TaskStart>();
  readonly started: Set<string> = new Set<string>();
  readonly tools: Map<string, string> = new Map<string, string>();
  tool(fact: Extract<CoreFact, { name: "toolStarted" | "toolEnded" }>): void {
    const { call } = fact.payload;
    const start = this.tools.get(call);
    if (fact.name === "toolStarted") {
      if (start !== undefined) {
        throw new Error("tool call already open");
      }
      this.tools.set(call, fact.id);
      return;
    }
    if (start === undefined || !fact.parents.includes(start)) {
      throw new Error("no matching tool call");
    }
    this.tools.delete(call);
  }
  prompt(fact: Extract<CoreFact, { name: "promptOpened" | "promptSettled" }>): void {
    const { prompt, native } = fact.payload;
    if (fact.name === "promptOpened") {
      if (
        this.seen.has(prompt) ||
        Array.from(this.prompts.values()).some((active) => active.payload.native === native)
      ) {
        throw new Error("reused prompt");
      }
      this.seen.add(prompt);
      this.prompts.set(prompt, fact);
      return;
    }
    const open = this.prompts.get(prompt);
    if (open === undefined) {
      throw new Error("prompt closed or unknown");
    }
    checkAnswer(open, fact);
    this.prompts.delete(prompt);
  }
  task(fact: Extract<CoreFact, { name: "taskStarted" | "taskEnded" }>): void {
    const { task } = fact.payload;
    const controls = authoritative(fact);
    if (fact.name === "taskStarted") {
      if (this.started.has(task) || fact.payload.parent === task) {
        throw new Error("invalid task identity or parent");
      }
      if (fact.payload.stop !== undefined && !controls) {
        throw new Error("display evidence cannot grant stop");
      }
      this.started.add(task);
      this.tasks.set(task, fact);
      return;
    }
    this.endTask(fact);
  }
  endTask(fact: Extract<CoreFact, { name: "taskEnded" }>): void {
    const { task } = fact.payload;
    const controls = authoritative(fact);
    const start = this.tasks.get(task) ?? this.unverified.get(task);
    if (start === undefined || !fact.parents.includes(start.id)) {
      throw new Error("no matching task");
    }
    if (fact.payload.status === "stopped" && !controls) {
      throw new Error("no task stop evidence");
    }
    if (fact.payload.status === "lost") {
      this.lost.add(task);
      this.unverified.delete(task);
    } else if (controls) {
      this.unverified.delete(task);
    } else if (authoritative(start)) {
      return;
    } else {
      this.unverified.set(task, start);
    }
    this.tasks.delete(task);
  }
}

export { Entities };
