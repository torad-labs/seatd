import type { PipeAction, TargetEntity } from "@seatd/protocol/pipe-actions.types";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isCoreFact, isName } from "@seatd/protocol/pipe-interfaces-core";
import { configKey } from "../actions/config-tickets.machine.ts";
import type { DrainState } from "../actions/drain-barriers.machine.ts";
import type { CurrentEntity } from "../actions/pipe-capability.policy.ts";
import { SETUP_ACTION_FACT } from "../drivers/claude-catalog.policy.ts";
import { DriverControls } from "./pipe-driver-controls.service.ts";
import type { StreamV2ManagedActions } from "./pipe-stream-actions.service.ts";

/** What the program said of an input, and why when it gave a reason. */
interface InputWord {
  readonly status: string;
  readonly reason?: string | undefined;
}

// One active generation. An unresolved ordinary action fences its lane, but never the
// stream of replies or the control lane. A protocol write is not evidence of entry.
class DriverState {
  readonly actions: StreamV2ManagedActions;
  readonly entities = new Map<string, CurrentEntity>();
  /** Whether each prompt asked for a secret: also one that is over, whose answer may come late. */
  readonly secrecy = new Map<string, boolean>();
  readonly dispatched = new Map<string, PipeAction>();
  readonly controls: DriverControls;
  /** Actions whose write is under way, and what was said of them since. */
  readonly writing = new Set<string>();
  readonly said = new Map<string, InputWord>();
  readonly generation: number;
  readonly hasConversation: boolean;
  readonly hasSession: boolean;
  configuration: PipeAction | undefined;
  isReady: boolean;

  get hasOpenTurn(): boolean {
    return [...this.entities.values()].some((entity) => entity.kind === "turn");
  }

  constructor(
    actions: StreamV2ManagedActions,
    {
      hasConversation,
      hasSession,
      hasSetup,
    }: Readonly<Record<"hasConversation" | "hasSession" | "hasSetup", boolean>>,
    generation = actions.driver.generation,
  ) {
    this.actions = actions;
    this.generation = generation;
    this.controls = new DriverControls(({ sender, id }, settled) => {
      actions.receiver?.server.evidence({ sender, id, generation: this.generation, ...settled });
    }, hasSetup);
    this.hasConversation = hasConversation;
    this.hasSession = hasSession;
    this.isReady = false;
  }

  ready(): void {
    if (!this.isReady) {
      this.isReady = true;
      this.actions.ready(this.generation);
    }
  }

  entity(target: TargetEntity): CurrentEntity | undefined {
    if (target.kind === "config" && this.isReady && configKey(`set_${target.id}`) !== undefined) {
      return { ...target, state: "active" };
    }
    return this.entities.get(`${target.kind}:${target.id}`);
  }

  asksNoSecret(prompt: string): boolean {
    return this.secrecy.get(prompt) === false;
  }

  activity(): DrainState {
    const { generation } = this;
    // Partial process coverage cannot prove absence of survivors, even after settlement.
    const active: DrainState["active"][number][] = [
      { generation, kind: "child", id: "partial-coverage", phase: "open" },
    ];
    if (
      !(this.isReady && this.hasConversation) ||
      this.dispatched.size > 0 ||
      this.configuration !== undefined ||
      this.controls.awaitsSetup
    ) {
      active.push({ generation, kind: "deferred", id: "pending", phase: "open" });
    }
    for (const { id, kind } of this.entities.values()) {
      if (kind === "turn" || kind === "prompt" || kind === "task") {
        active.push({ generation, kind, id, phase: "open" });
      }
    }
    return { generation, active };
  }

  track(action: PipeAction): boolean {
    if (this.hasConversation && (action.kind === "input" || action.kind === "steer")) {
      this.dispatched.set(action.id, action);
      return true;
    }
    if (this.controls.track(action)) {
      return true;
    }
    // Only the session's own word settles a setting, so an adapter that never gives it is not waited for.
    if (this.hasSession && (configKey(action.kind) !== undefined || action.kind === "open")) {
      this.configuration = action;
      return true;
    }
    return false;
  }

  /** What is said of these inputs is not final before the write they need is over. */
  beginWrite(inputs: readonly string[]): void {
    for (const input of inputs) {
      this.writing.add(input);
    }
  }

  /** That write is over. What was said of its inputs meanwhile holds only if they went in. */
  endWrite(inputs: readonly string[], isWritten: boolean): void {
    for (const input of inputs) {
      const word = this.said.get(input);
      this.said.delete(input);
      if (this.writing.delete(input) && isWritten && word !== undefined) {
        this.confirm(input, word);
      }
    }
  }

  confirm(input: string, word: InputWord): void {
    const { status, reason } = word;
    if (this.writing.has(input)) {
      this.said.set(input, word);
      return;
    }
    const action = this.dispatched.get(input);
    if (action === undefined) {
      return;
    }
    const { sender, id } = action;
    if (status === "entered" || status === "absorbed") {
      this.dispatched.delete(input);
      this.actions.receiver?.server.evidence({ sender, id, generation: this.generation, outcome: "entered" });
    } else if (status === "dropped" || status === "withdrawn") {
      this.dispatched.delete(input);
      this.actions.receiver?.server.evidence({
        sender,
        id,
        generation: this.generation,
        outcome: "refused",
        detail: reason ?? status,
      });
    }
  }

  session({ status, detail, reason }: Fields): void {
    if (status !== "failed" && status !== "ready") {
      return;
    }
    if (!this.isReady && status === "failed") {
      throw new Error("program refused adapter initialization");
    }
    const action = this.configuration;
    if (action !== undefined) {
      this.configuration = undefined;
      const words = detail ?? reason;
      let outcome: "refused" | "applied" = "refused";
      if (status === "ready") {
        outcome = "applied";
      }
      this.actions.receiver?.server.evidence({
        sender: action.sender,
        id: action.id,
        generation: this.generation,
        outcome,
        ...(outcome === "refused" && isName(words) && { detail: words }),
      });
    }
    this.ready();
  }

  record(fact: AdapterFact): void {
    if (fact.generation !== this.generation) {
      return;
    }
    if (fact.name === "session") {
      this.session(fact.payload);
    }
    if (fact.name === "taskStopRefused") {
      this.controls.stopRefused(fact);
    }
    if (fact.name === SETUP_ACTION_FACT) {
      this.controls.setupAnswered(fact);
    }
    if (!isCoreFact(fact)) {
      return;
    }
    switch (fact.name) {
      case "input":
        this.confirm(fact.payload.input, fact.payload);
        break;
      case "turnOpened":
        this.entities.set(`turn:${fact.payload.turn}`, {
          kind: "turn",
          id: fact.payload.turn,
          state: "open",
        });
        break;
      case "turnEnded":
        this.entities.delete(`turn:${fact.payload.turn}`);
        this.controls.turnEnded(fact.payload.turn, fact.payload.status);
        break;
      case "taskStarted":
        this.entities.set(`task:${fact.payload.task}`, {
          kind: "task",
          id: fact.payload.task,
          state: "open",
        });
        break;
      case "taskEnded":
        this.entities.delete(`task:${fact.payload.task}`);
        this.controls.taskEnded(fact.payload.task, fact.payload.status);
        break;
      case "promptOpened": {
        const { prompt, kind, callFingerprint, secretAnswers = [] } = fact.payload;
        this.secrecy.set(prompt, secretAnswers.length > 0);
        this.entities.set(`prompt:${prompt}`, {
          kind: "prompt",
          id: prompt,
          state: "open",
          promptType: kind,
          ...(callFingerprint !== undefined && { callFingerprint }),
        });
        break;
      }
      case "promptSettled":
        this.entities.delete(`prompt:${fact.payload.prompt}`);
        break;
      default:
        break;
    }
  }
}

export { DriverState };
