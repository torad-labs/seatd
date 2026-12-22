import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type {
  TaskEndedFact,
  TaskStartedFact,
  ToolEndedFact,
  ToolStartedFact,
  TurnUsedFact,
} from "../../acp/acp-interaction-work.types.ts";
import type { Conversation } from "../acp/rpc-turns.service.ts";

/** What a task is, by the bridge's name for its kind. Any other runs a command. */
const TASKS: ReadonlyMap<string, string> = new Map([
  ["local_agent", "subagent"],
  ["local_workflow", "workflow"],
]);
const ENDS: ReadonlyMap<string, string> = new Map([
  ["completed", "succeeded"],
  ["failed", "failed"],
  ["stopped", "stopped"],
]);

/** The tools a turn calls, the tasks beside the turns and what each turn used. */
class AgyWork {
  readonly turns: Conversation;
  readonly owner: string;
  /** The fact that started each call and each task still running, by its id. */
  readonly #calls = new Map<string, string>();
  readonly #tasks = new Map<string, string>();
  constructor(turns: Conversation, owner: string) {
    this.turns = turns;
    this.owner = owner;
  }

  tool(fact: ToolStartedFact | ToolEndedFact): void {
    const { turns } = this;
    const { call } = fact;
    if (fact.status === "started") {
      const { tool, input } = fact;
      const turn = turns.active?.turn ?? null;
      this.#calls.set(call, turns.emit("toolStarted", { call, tool, turn, input }, turns.parents));
      return;
    }
    const { outcome: result, output } = fact;
    this.#endCall(call, { result, ...(output !== undefined && { output }) });
  }

  #endCall(call: string, end: Fields): void {
    const start = this.#calls.get(call);
    if (start !== undefined) {
      this.#calls.delete(call);
      this.turns.emit("toolEnded", { call, ...end }, [start]);
    }
  }

  task(fact: TaskStartedFact | TaskEndedFact): void {
    const { turns, owner } = this;
    const task = `${turns.source.generation}:task:${fact.task}`;
    if (fact.status === "ended") {
      this.#endTask(task, ENDS.get(fact.outcome) ?? "lost");
      return;
    }
    const { title } = fact;
    const id = turns.emit(
      "taskStarted",
      {
        task,
        kind: TASKS.get(fact.work) ?? "background",
        owner,
        parent: turns.active?.turn ?? owner,
        ...(isName(title) && { title }),
      },
      turns.parents,
    );
    this.#tasks.set(task, id);
  }

  #endTask(task: string, status: string): void {
    const start = this.#tasks.get(task);
    if (start !== undefined) {
      this.#tasks.delete(task);
      this.turns.emit("taskEnded", { task, status }, [start]);
    }
  }

  /** Told before the end of the turn it is of, so whoever reads that end knows what the turn came to. */
  used(fact: TurnUsedFact): void {
    const { billed, context, tokens, durationMs, window, model } = fact;
    const parts = { ...tokens };
    const about = {
      scope: `${this.turns.source.generation}:${fact.turn}`,
      ...(isName(model) && { model }),
    };
    if (billed !== undefined && billed > 0) {
      this.#use({
        ...about,
        quantity: billed,
        measurement: "tokens",
        mode: "incremental",
        provenance: "session/prompt",
        parts,
      });
    }
    if (context !== undefined && context > 0) {
      this.#use({
        ...about,
        quantity: context,
        measurement: "context",
        mode: "snapshot",
        provenance: "seatd_context_tokens",
        limit: window,
        ...(billed === undefined && { parts }),
      });
    }
    this.#use({
      ...about,
      quantity: durationMs,
      unit: "ms",
      measurement: "time",
      mode: "incremental",
      provenance: "turn",
    });
  }

  #use(usage: Fields): void {
    const { active, parents } = this.turns;
    let of: string[] = [];
    if (active?.turn === usage.scope) {
      of = parents;
    }
    this.turns.emit("usage", { unit: "tokens", ...usage }, of);
  }

  lose(): void {
    for (const call of [...this.#calls.keys()]) {
      this.#endCall(call, { result: "lost" });
    }
    for (const task of [...this.#tasks.keys()]) {
      this.#endTask(task, "lost");
    }
  }
}

export { AgyWork };
