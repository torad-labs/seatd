import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { drawnCallOf } from "../../acp/acp-interaction-calls.policy.ts";
import type {
  NoteFact,
  TaskEndedFact,
  TaskStartedFact,
  ToolEndedFact,
  ToolStartedFact,
  TurnUsedFact,
} from "../../acp/acp-interaction-work.types.ts";
import type { Conversation } from "../acp/rpc-turns.service.ts";
import { ClaudeSessionFacts } from "../claude-session-facts.service.ts";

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
  /** The drawer's label for a task. Only the trace can make it live. */
  readonly #rows = new Map<string, string | null>();
  /** The task each stop still unanswered was asked of, by the stop's id. */
  readonly #stops = new Map<string, { readonly task: string; readonly start: string }>();
  readonly #session: ClaudeSessionFacts;
  constructor(turns: Conversation, owner: string) {
    this.turns = turns;
    this.owner = owner;
    this.#session = new ClaudeSessionFacts(turns.source);
  }

  tool(fact: ToolStartedFact | ToolEndedFact): void {
    const { turns } = this;
    const { call } = fact;
    if (fact.status === "started") {
      const { tool, input } = fact;
      const turn = turns.active?.turn ?? null;
      this.#calls.set(
        call,
        turns.emit("toolStarted", { call, nativeCall: drawnCallOf(call), tool, turn, input }, turns.parents),
      );
      turns.facts.push(...this.#session.called(tool, input, turns.active?.turn));
      return;
    }
    const { outcome: result, app } = fact;
    let { output } = fact;
    if (result === "lost" && fact.isCompacted === true) {
      this.#endCall(call, { result, isCompacted: true });
      return;
    }
    if (result === "lost") {
      output ??= "The turn ended while agy was still running this call.";
    }
    this.#endCall(call, {
      result,
      ...(isName(fact.resultUuid) && { resultUuid: fact.resultUuid }),
      ...(output !== undefined && { output }),
      ...(app !== undefined && { app }),
    });
  }

  #endCall(call: string, end: Fields): void {
    const start = this.#calls.get(call);
    if (start !== undefined) {
      this.#calls.delete(call);
      this.turns.emit("toolEnded", { call, nativeCall: drawnCallOf(call), ...end }, [start]);
    }
  }

  get #prefix(): string {
    return `${this.turns.source.generation}:task:`;
  }

  display({ kind, ...display }: Fields): boolean {
    if (
      (kind === "inputShown" && isName(display.input)) ||
      (kind === "messageBoundary" && isName(display.id) && isName(display.status))
    ) {
      this.turns.emit(kind, display, this.turns.parents);
      return true;
    }
    if (kind === "notice" && isName(display.status)) {
      this.turns.emit("notice", display);
      return true;
    }
    if (kind === "taskList" && Array.isArray(display.rows)) {
      this.turns.emit("taskList", { rows: display.rows });
      return true;
    }
    const { call, task, tools } = display;
    if (!isName(call)) {
      return false;
    }
    if (kind === "childTools" && Array.isArray(tools)) {
      this.#childTools(call, tools.filter(isObject));
      return true;
    }
    if (!(isName(task) && (kind === "taskRow" || kind === "taskProgress"))) {
      return false;
    }
    this.#row(kind, task, call, display);
    return true;
  }

  /** A row is a label only; the trace’s separate taskStarted is the authority for Stop. */
  #row(kind: string, row: string, native: string, display: Fields): void {
    const task = this.#prefix + row;
    // A resumed session may resolve a carried command before it opens its agent. Its first
    // display can be its last. Keep a closed row distinct from one we have never seen.
    const known = this.#rows.get(task);
    if (known === undefined && (display.status === "started" || display.work === "local_bash")) {
      this.#rows.set(task, native);
    }
    if (this.#rows.get(task) !== native) {
      return;
    }
    const parents = [this.#tasks.get(task)].filter((id) => id !== undefined);
    this.turns.emit(kind, { ...display, row, task, call: native }, parents);
    if (display.status === "ended") {
      this.#rows.set(task, null);
    }
  }

  #childTools(call: string, tools: readonly Fields[]): void {
    for (const [task, row] of this.#rows) {
      const parent = this.#tasks.get(task);
      if (row === call && parent !== undefined) {
        this.turns.emit("taskProgress", { task, tools }, [parent], "transcript");
        return;
      }
    }
  }

  task(fact: TaskStartedFact | TaskEndedFact): void {
    const { turns, owner } = this;
    const task = `${this.#prefix}${fact.task}`;
    if (fact.status === "ended") {
      this.#endTask(task, ENDS.get(fact.outcome) ?? "lost", fact.summary);
      return;
    }
    const { title } = fact;
    const row = this.#rows.get(task) ?? undefined;
    let kind = TASKS.get(fact.work) ?? "background";
    if (fact.isForeground === true) {
      kind = "foreground";
    }
    const id = turns.emit(
      "taskStarted",
      {
        task,
        kind,
        owner,
        parent: turns.active?.turn ?? owner,
        ...(isName(title) && { title }),
        stop: task,
        ...(row !== undefined && { call: row, row: fact.task }),
      },
      turns.parents,
    );
    this.#tasks.set(task, id);
  }

  #endTask(task: string, status: string, summary?: string): void {
    const start = this.#tasks.get(task);
    if (start !== undefined) {
      this.#tasks.delete(task);
      this.turns.emit("taskEnded", { task, status, ...(isName(summary) && { summary }) }, [start]);
    }
  }

  /** The bridge's own name for the task a stop is asked of; none when it does not run. */
  stop(action: string, task: unknown): string | undefined {
    if (typeof task !== "string") {
      return undefined;
    }
    const start = this.#tasks.get(task);
    if (start === undefined) {
      return undefined;
    }
    this.#stops.set(action, { task, start });
    return task.slice(this.#prefix.length);
  }

  /** The bridge's answer to a stop. A yes proves nothing: the task's own end does. */
  stopAnswered(action: string, detail: string | undefined, code?: string): void {
    const stop = this.#stops.get(action);
    this.#stops.delete(action);
    if (stop !== undefined && detail !== undefined) {
      this.turns.emit("taskStopRefused", { task: stop.task, action, detail, ...(isName(code) && { code }) }, [
        stop.start,
      ]);
    }
  }

  /** What the session says of itself: its settings and its compactions. */
  note(fact: NoteFact): void {
    const { facts, active } = this.turns;
    const session = this.#session;
    const turn = active?.turn;
    if (fact.kind === "settings") {
      facts.push(...session.settings(fact.status, { ...fact.settings }));
    } else if (fact.status === "started") {
      facts.push(...session.compacts(turn));
    } else if (fact.status === "over") {
      facts.push(...session.over(turn));
    } else {
      const { tokensBefore } = fact;
      const details = { ...(tokensBefore !== undefined && { tokensBefore }) };
      facts.push(session.compacted("finished", turn, details));
    }
  }

  /** Told before the end of the turn it is of, so whoever reads that end knows what the turn came to. */
  used(fact: TurnUsedFact): void {
    const { billed, context, tokens, durationMs, window, model } = fact;
    const parts = { ...tokens };
    const hasCount = (count: number | undefined): count is number => count !== undefined && count > 0;
    const about = {
      scope: `${this.turns.source.generation}:${fact.turn}`,
      ...(isName(model) && { model }),
    };
    if (hasCount(billed)) {
      this.#use({
        ...about,
        quantity: billed,
        measurement: "tokens",
        mode: "incremental",
        provenance: "seatd_billed_tokens",
        parts,
      });
    }
    if (hasCount(context)) {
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
      ...(!hasCount(context) && { contextWindow: window }),
      // Counts by kind that make up no total bill nobody, so they go with the one fact that is no count of tokens.
      ...(!(hasCount(billed) || hasCount(context)) && Object.values(parts).some(hasCount) && { parts }),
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

  /** A compaction the turn leaves unfinished is over with it: its connection may be gone, and say nothing more. */
  turnOver(): void {
    this.turns.facts.push(...this.#session.over(this.turns.active?.turn));
  }

  lose(): void {
    this.turnOver();
    for (const call of [...this.#calls.keys()]) {
      this.#endCall(call, { result: "lost" });
    }
    for (const task of [...this.#tasks.keys()]) {
      this.#endTask(task, "lost");
    }
  }
}

export { AgyWork };
