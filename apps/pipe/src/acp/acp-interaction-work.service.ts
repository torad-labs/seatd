import type { FactHead } from "./acp-interaction.types.ts";
import { toldCallOf } from "./acp-interaction-calls.policy.ts";
import { emit, heardOn } from "./acp-interaction-facts.service.ts";
import type { BoundGeneration, TraceState } from "./acp-interaction-state.types.ts";
import type {
  Noted,
  RunningTask,
  SaidFact,
  SettingsHeld,
  TaskEnding,
  ToolEndedFact,
  TurnOutput,
  WorkFact,
} from "./acp-interaction-work.types.ts";

/*
 * The interaction trace's work: what a turn said, the tools it called, the tasks running beside it and what it used.
 * A call ends once, with its result or with its turn. A task ends once, however it is told to.
 */

type Told<Kind extends TurnOutput["kind"]> = Extract<TurnOutput, { readonly kind: Kind }>;

function say(
  state: TraceState,
  held: BoundGeneration,
  { status, text }: Pick<SaidFact, "status" | "text">,
): void {
  const { turn } = held;
  if (turn === undefined) {
    return;
  }
  emit(
    state,
    held.generation,
    (head: FactHead): WorkFact => ({ ...head, kind: "said", status, turn: turn.id, text }),
  );
}

function startTool(state: TraceState, held: BoundGeneration, started: Told<"tool">): void {
  const { turn } = held;
  const { tool, title, input } = started;
  const call = toldCallOf(held.generation, started.call);
  if (turn === undefined || state.calls.has(call)) {
    return;
  }
  state.calls.set(call, { generation: held.generation, turn: turn.id });
  emit(
    state,
    held.generation,
    (head: FactHead): WorkFact => ({
      ...head,
      kind: "tool",
      status: "started",
      call,
      turn: turn.id,
      tool,
      title,
      input: structuredClone(input),
    }),
  );
}

function endTool(
  state: TraceState,
  call: string,
  end: Pick<ToolEndedFact, "outcome" | "app" | "resultUuid"> & { readonly output?: string | undefined },
): void {
  const open = state.calls.get(call);
  if (open === undefined) {
    return;
  }
  state.calls.delete(call);
  const { outcome, output, app } = end;
  emit(
    state,
    open.generation,
    (head: FactHead): WorkFact => ({
      ...head,
      kind: "tool",
      status: "ended",
      call,
      turn: open.turn,
      outcome,
      output,
      ...(end.resultUuid !== undefined && { resultUuid: end.resultUuid }),
      ...(app !== undefined && { app }),
      ...(open.isCompacted && { isCompacted: true }),
    }),
  );
}

/** The turn is over, so a call of it without a result will have none here. */
function loseTools(state: TraceState, turn: string): void {
  for (const [call, open] of [...state.calls]) {
    if (open.turn === turn) {
      endTool(state, call, { outcome: "lost" });
    }
  }
}

function endTask(state: TraceState, ending: TaskEnding): void {
  const open = state.tasks.get(ending.task);
  if (open === undefined) {
    return;
  }
  state.tasks.delete(ending.task);
  const { task, outcome } = ending;
  let summary: string | undefined;
  if (ending.summary.length > 0) {
    ({ summary } = ending);
  }
  emit(
    state,
    open.generation,
    (head: FactHead): WorkFact => ({ ...head, kind: "task", status: "ended", task, outcome, summary }),
  );
}

/**
 * Every task running now, on the connection that says so. One not told before has started. One this connection listed
 * before and lists no more runs no more; one an earlier connection left is only told again once it was looked for.
 */
function listTasks(state: TraceState, held: BoundGeneration, running: readonly RunningTask[]): void {
  const { generation } = held;
  for (const { task, work, title, isForeground } of running) {
    if (!state.tasks.has(task)) {
      emit(
        state,
        generation,
        (head: FactHead): WorkFact => ({
          ...head,
          kind: "task",
          status: "started",
          ...(isForeground === true && { isForeground }),
          task,
          work,
          title,
          turn: held.turn?.id,
        }),
      );
    }
    state.tasks.set(task, { generation, work });
  }
  const listed = new Set(running.map(({ task }) => task));
  for (const [task, open] of [...state.tasks]) {
    if (open.generation === generation && !listed.has(task)) {
      endTask(state, { task, outcome: "unreported", summary: "" });
    }
  }
}

/** A subagent runs in its `agy` and goes with it. A command outlives it, and is looked for again. */
function loseSubagents(state: TraceState, generation: number): void {
  for (const [task, open] of [...state.tasks]) {
    if (open.generation === generation && open.work === "local_agent") {
      endTask(state, { task, outcome: "unreported", summary: "" });
    }
  }
}

function noteUsed(state: TraceState, connection: object, used: Told<"used">): void {
  const ended = state.ended.get(connection);
  if (ended === undefined) {
    return;
  }
  state.ended.delete(connection);
  const { kind: _, ...told } = used;
  emit(
    state,
    ended.generation,
    (head: FactHead): WorkFact => ({ ...head, kind: "used", status: "turn", turn: ended.turn, ...told }),
  );
}

function noteToolResult(state: TraceState, held: BoundGeneration, result: Told<"tool-result">): void {
  let outcome: "ok" | "error" = "ok";
  if (result.isError) {
    outcome = "error";
  }
  const call = toldCallOf(held.generation, result.call);
  if (result.isUnpaired !== true || state.calls.has(call)) {
    endTool(state, call, { outcome, output: result.text, app: result.app, resultUuid: result.resultUuid });
    return;
  }
  emit(
    state,
    held.generation,
    (head: FactHead): WorkFact => ({
      ...head,
      kind: "toolReport",
      ...(result.resultUuid !== undefined && { resultUuid: result.resultUuid }),
      status: "shown",
      call: result.call,
      text: result.text,
      isError: result.isError,
    }),
  );
}

function isNoted(output: TurnOutput): output is Noted {
  return output.kind === "settings" || output.kind === "compaction";
}

function noteSettings(state: TraceState, settings: SettingsHeld): void {
  const held = [...state.bound.values()].find(({ isReleased }) => !isReleased);
  emit(
    state,
    held?.generation,
    (head: FactHead): WorkFact => ({ ...head, kind: "settings", status: "session", settings }),
  );
}

/** What the drawer of a connection drew. A connection let go of says nothing more, but what its last turn used. */
function noteWork(state: TraceState, connection: object, output: TurnOutput): void {
  if (output.kind === "used") {
    noteUsed(state, connection, output);
    return;
  }
  if (output.kind === "task-end") {
    endTask(state, output);
    return;
  }
  const held = heardOn(state, connection);
  if (held === undefined) {
    return;
  }
  if (isNoted(output)) {
    emit(state, held.generation, (head: FactHead): WorkFact => ({ ...head, ...structuredClone(output) }));
  } else {
    noteOn(state, held, output);
  }
}

function noteOn(
  state: TraceState,
  held: BoundGeneration,
  output: Exclude<TurnOutput, Told<"used" | "task-end"> | Noted>,
): void {
  switch (output.kind) {
    case "text":
    case "thinking":
      say(state, held, { status: output.kind, text: output.text });
      break;
    case "message-end":
      say(state, held, { status: "end", text: "" });
      break;
    case "tool":
      startTool(state, held, output);
      break;
    case "tool-compacted": {
      const open = state.calls.get(toldCallOf(held.generation, output.call));
      if (open !== undefined) {
        open.isCompacted = true;
      }
      break;
    }
    case "tool-result":
      noteToolResult(state, held, output);
      break;
    case "tasks":
      listTasks(state, held, output.running);
      break;
    default:
  }
}

export { endTask, loseSubagents, loseTools, noteSettings, noteWork };
