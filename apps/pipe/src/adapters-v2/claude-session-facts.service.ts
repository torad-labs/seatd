import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { Evidence } from "./pipe-evidence.service.ts";

/** Tools a program keeps its plan with, and where their input holds its steps. */
const PLAN_TOOLS: ReadonlyMap<unknown, string> = new Map([
  ["TodoWrite", "todos"],
  ["update_steps", "steps"],
]);
/** How far a step is, by every name a program gives it. */
const STEP_STATUSES: ReadonlyMap<unknown, string> = new Map([
  ["in_progress", "in_progress"],
  ["inProgress", "in_progress"],
  ["completed", "completed"],
  ["done", "completed"],
]);
const SETTINGS = ["model", "effort", "mode"] as const;

function stepsOf(steps: unknown): Fields[] | undefined {
  if (!Array.isArray(steps)) {
    return undefined;
  }
  return steps.filter(isObject).flatMap((step) => {
    const title = step.title ?? step.content ?? step.step;
    if (!isName(title)) {
      return [];
    }
    return [{ title, status: STEP_STATUSES.get(step.status) ?? "pending" }];
  });
}

/** What a session says of itself rather than of its answer: its plan, its settings and its compactions. */
class ClaudeSessionFacts {
  readonly source: Evidence;
  /** The last value told of each setting, by who told it. */
  readonly told = new Map<string, string | null>();
  lastPlan = "[]";
  /** The fact that began the compaction under way. */
  compacting: string | undefined;
  constructor(source: Evidence) {
    this.source = source;
  }
  /** The plan a message's calls set. */
  planned(message: unknown, turn: string | undefined): AdapterFact[] {
    if (!(isObject(message) && Array.isArray(message.content))) {
      return [];
    }
    return message.content.filter(isObject).flatMap((block) => {
      if (block.type !== "tool_use" || !isObject(block.input)) {
        return [];
      }
      return this.called(block.name, block.input, turn);
    });
  }
  /** The plan a call of `tool` sets, if it is one that keeps it. */
  called(tool: unknown, input: Fields, turn: string | undefined): AdapterFact[] {
    const field = PLAN_TOOLS.get(tool);
    if (field === undefined) {
      return [];
    }
    return this.plan(input[field], turn);
  }
  system(frame: Fields, turn: string | undefined): AdapterFact[] {
    const facts = this.plan(frame.seatd_plan, turn);
    if (isObject(frame.seatd_settings)) {
      facts.push(...this.settings("program", frame.seatd_settings));
    }
    if (frame.subtype === "init" || frame.subtype === "status") {
      facts.push(...this.settings("session", { model: frame.model, mode: frame.permissionMode }));
    }
    return [...facts, ...this.#compaction(frame, turn)];
  }
  plan(given: unknown, turn: string | undefined): AdapterFact[] {
    const steps = stepsOf(given);
    const plan = JSON.stringify(steps);
    if (steps === undefined || plan === this.lastPlan) {
      return [];
    }
    this.lastPlan = plan;
    return [this.source.fact("plan", { steps, turn: turn ?? null })];
  }
  /**
   * `session` is what the session was started or told to use, and `program` what the program says it uses. A setting
   * left out is as it was, and one that is null is held no more.
   */
  settings(from: "session" | "program", settings: Fields): AdapterFact[] {
    const changed = SETTINGS.flatMap((key) => {
      const value = settings[key];
      const told = this.told.get(`${from}:${key}`) ?? null;
      if (!(value === null || isName(value)) || told === value) {
        return [];
      }
      this.told.set(`${from}:${key}`, value);
      return [[key, value]];
    });
    if (changed.length === 0) {
      return [];
    }
    return [this.source.fact("settings", { from, ...Object.fromEntries(changed) })];
  }
  #compaction(frame: Fields, turn: string | undefined): AdapterFact[] {
    if (frame.subtype === "compact_boundary") {
      const { compact_metadata: said } = frame;
      let details: Fields = {};
      if (isObject(said)) {
        details = {
          ...(isName(said.trigger) && { trigger: said.trigger }),
          ...(typeof said.pre_tokens === "number" && { tokensBefore: said.pre_tokens }),
        };
      }
      return [this.compacted("finished", turn, details)];
    }
    if (frame.subtype !== "status") {
      return [];
    }
    if (frame.status === "compacting") {
      return this.compacts(turn);
    }
    if (frame.compact_result === "failed") {
      const { compact_error: detail } = frame;
      return [this.compacted("failed", turn, { ...(isName(detail) && { detail }) })];
    }
    return [];
  }
  compacts(turn: string | undefined): AdapterFact[] {
    if (this.compacting !== undefined) {
      return [];
    }
    const fact = this.source.fact("compaction", { status: "started", turn: turn ?? null });
    this.compacting = fact.id;
    return [fact];
  }
  /** The turn is over, so a compaction that has not finished will not. */
  over(turn: string | undefined): AdapterFact[] {
    if (this.compacting === undefined) {
      return [];
    }
    return [this.compacted("abandoned", turn, {})];
  }
  compacted(status: string, turn: string | undefined, details: Fields): AdapterFact {
    const parents = [this.compacting].filter((id) => id !== undefined);
    this.compacting = undefined;
    return this.source.fact("compaction", { status, turn: turn ?? null, ...details }, { parents });
  }
}

export { ClaudeSessionFacts };
