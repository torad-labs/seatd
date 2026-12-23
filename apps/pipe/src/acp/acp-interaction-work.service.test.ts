import { expect, test } from "bun:test";
import {
  askPermission,
  barrier,
  callTool,
  closeScene,
  control,
  END_TURN,
  facts,
  type InteractionScene,
  interactionScene,
  results,
  say,
  send,
  think,
  update,
} from "./_acp-interaction-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { createInteractionTrace, type InteractionTrace } from "./acp-interaction.service.ts";
import type { SessionFact, TurnOutput, WorkFact } from "./acp-interaction-work.types.ts";

/*
 * What the trace tells of a turn's work: every word as it comes, each call from its start to its one end, each task
 * from the list it first stands in to its one end, and what a turn used once it is known.
 */

const A = "5eed0000-0000-4000-8000-0000000000a1";
const ASK = 7;
const WINDOW = 1000;
/** The first message given, its turn's end and use, and the next message given. */
const UP_TO_NEXT = 4;
const TURN_TO_TURN = /ended|used|dispatched/u;

/** Each fact as a line a reader can compare. */
function lineOf(fact: SessionFact): string {
  switch (fact.kind) {
    case "said":
      return `${fact.status} "${fact.text}" ${fact.turn}`;
    case "tool":
      if (fact.status === "started") {
        return `call ${fact.call} ${fact.tool} ${fact.turn}`;
      }
      return `call ${fact.call} ${fact.outcome} ${fact.turn}`;
    case "task":
      if (fact.status === "started") {
        return `task ${fact.task} ${fact.work} ${fact.turn ?? "-"} g${fact.generation}`;
      }
      return `task ${fact.task} ${fact.outcome} g${fact.generation}`;
    case "used":
      return `used ${fact.turn} ${fact.error ?? "-"}`;
    default:
      return `${fact.kind} ${fact.status}`;
  }
}

function work(scene: InteractionScene): readonly WorkFact[] {
  return scene.seen.filter((seen) => seen.kind === "work").map((seen) => seen.fact);
}

function told(): { readonly trace: InteractionTrace; lines(): readonly string[] } {
  const seen: SessionFact[] = [];
  const trace = createInteractionTrace({
    source: "session",
    observe: (fact: SessionFact): void => {
      seen.push(fact);
    },
  });
  return { trace, lines: () => seen.map(lineOf) };
}

function used(error?: string): TurnOutput {
  const tokens = { input: 1, output: 1, cacheRead: 0, cacheWritten: 0 };
  return {
    kind: "used",
    model: "gem",
    window: WINDOW,
    tokens,
    billed: undefined,
    context: undefined,
    durationMs: 1,
    error,
  };
}

function command(task: string): {
  readonly task: string;
  readonly work: "local_bash";
  readonly title: string;
} {
  return { task, work: "local_bash", title: "sleep" };
}

async function firstTurn(scene: InteractionScene): Promise<void> {
  send(scene, A);
  await waitUntil(() => scene.prompts.length === 1, "A given to agy");
}

async function answered(scene: InteractionScene): Promise<void> {
  await barrier(scene.agys[0]);
  scene.prompts[0]?.resolve(END_TURN);
  await waitUntil(() => results(scene).length === 1, "A's result");
}

test("a turn's thoughts, words, call and result are told as they come, and what it used after its end", async () => {
  const scene = await interactionScene();
  const [agy] = scene.agys;
  try {
    await firstTurn(scene);
    think(agy, "Which folder?");
    say(agy, "Let me look.");
    callTool(agy, "call-1");
    say(agy, "Two ");
    say(agy, "files.");
    await answered(scene);
  } finally {
    await closeScene(scene);
  }
  expect(work(scene).map(lineOf)).toEqual([
    "settings session",
    "settings session",
    'thinking "Which folder?" turn-1',
    'text "Let me look." turn-1',
    "call call-1 Read turn-1",
    "call call-1 ok turn-1",
    'text "Two " turn-1',
    'text "files." turn-1',
    "used turn-1 -",
  ]);
  const order = scene.seen.flatMap((seen) => {
    if (seen.kind === "frame") {
      return [];
    }
    return [seen.fact.seq];
  });
  expect(order).toEqual(order.toSorted((one, other) => one - other));
  const last = scene.seen.findLastIndex((seen) => seen.kind === "work" && seen.fact.kind === "used");
  const ended = scene.seen.findIndex((seen) => seen.kind === "fact" && lineOf(seen.fact) === "turn ended");
  const result = scene.seen.findIndex((seen) => seen.kind === "frame" && seen.line.type === "result");
  expect([ended < last, last < result]).toEqual([true, true]);
});

test("a plan, a setting and a mode are told when agy says them, and a mode when the session takes it", async () => {
  const scene = await interactionScene();
  const [agy] = scene.agys;
  try {
    await firstTurn(scene);
    update(agy, { sessionUpdate: "plan", entries: [{ content: "Look", status: "pending" }] });
    update(agy, { sessionUpdate: "current_mode_update", currentModeId: "plan" });
    update(agy, { sessionUpdate: "session_info_update", title: "Looking" });
    await barrier(agy);
    await control(scene, "mode-1", { subtype: "set_permission_mode", mode: "dontAsk" });
    await answered(scene);
  } finally {
    await closeScene(scene);
  }
  const notes = work(scene).filter((fact) => fact.kind === "plan" || fact.kind === "settings");
  // The first two are what the session runs with, as it starts and as its `agy` is taken in.
  expect(notes.slice(2)).toMatchObject([
    { kind: "plan", steps: [{ title: "Look", status: "pending" }] },
    { kind: "settings", status: "program", settings: { mode: "plan" } },
    { kind: "settings", status: "session", settings: { mode: "dontAsk" } },
  ]);
});

test("a permission is told with the call it is about and everything the person is shown of it", async () => {
  const scene = await interactionScene();
  try {
    await firstTurn(scene);
    askPermission(scene.agys[0], ASK, "call-1");
    await waitUntil(() => facts(scene).some((fact) => fact.kind === "prompt"), "the prompt");
  } finally {
    await closeScene(scene);
  }
  const started = work(scene).find(
    (fact): fact is Extract<WorkFact, { kind: "tool" }> => fact.kind === "tool",
  );
  const input = Object.fromEntries([
    ["file_path", "notes.md"],
    ["old_string", ""],
    ["new_string", ""],
  ]);
  expect(started).toMatchObject({ call: "call-1", tool: "Edit", input });
  expect(facts(scene).find((fact) => fact.kind === "prompt")).toMatchObject({
    ask: "permission",
    call: "call-1",
    tool: "Edit",
    title: "Write notes.md",
    input,
  });
});

test("a call without a result is lost with its turn, and what is said of it later changes nothing", () => {
  const { trace, lines } = told();
  const agy = {};
  trace.bind(agy, undefined);
  trace.openTurn(agy, null);
  trace.turnOutput(agy, { kind: "tool", call: "c-1", tool: "Bash", title: undefined, input: {} });
  trace.endTurn(agy, { opener: null, outcome: "succeeded", stopReason: "end_turn" });
  trace.turnOutput(agy, { kind: "tool-result", call: "c-1", text: "late", isError: false });
  trace.turnOutput(agy, { kind: "text", text: "after the turn" });
  expect(lines()).toEqual([
    "generation bound",
    "turn opened",
    "call c-1 Bash turn-1",
    "call c-1 lost turn-1",
    "turn ended",
  ]);
});

test("a task starts with the first list it is in and ends once, told or no longer listed", () => {
  const { trace, lines } = told();
  const agy = {};
  trace.bind(agy, undefined);
  trace.turnOutput(agy, { kind: "tasks", running: [command("t-1"), command("t-2")] });
  trace.turnOutput(agy, { kind: "tasks", running: [command("t-1"), command("t-2")] });
  trace.turnOutput(agy, { kind: "task-end", task: "t-1", outcome: "failed", summary: "exit 1" });
  trace.turnOutput(agy, { kind: "tasks", running: [command("t-2")] });
  trace.turnOutput(agy, { kind: "tasks", running: [] });
  trace.endTask({ task: "t-2", outcome: "completed", summary: "" });
  expect(lines()).toEqual([
    "generation bound",
    "task t-1 local_bash - g1",
    "task t-2 local_bash - g1",
    "task t-1 failed g1",
    "task t-2 unreported g1",
  ]);
});

test("a command outlives its connection and a subagent does not", () => {
  const { trace, lines } = told();
  const [first, second] = [{}, {}];
  trace.bind(first, undefined);
  const subagent = { task: "a-1", work: "local_agent", title: "look" } as const;
  trace.turnOutput(first, { kind: "tasks", running: [command("t-1"), subagent] });
  trace.retire(first);
  trace.bind(second, undefined);
  // The new connection is not told yet which commands still run.
  trace.turnOutput(second, { kind: "tasks", running: [] });
  trace.turnOutput(second, { kind: "tasks", running: [command("t-1")] });
  trace.endTask({ task: "t-1", outcome: "stopped", summary: "Stopped" });
  expect(lines().filter((line) => line.startsWith("task"))).toEqual([
    "task t-1 local_bash - g1",
    "task a-1 local_agent - g1",
    "task a-1 unreported g1",
    "task t-1 stopped g2",
  ]);
});

test("what a turn used is told once, also when its connection is gone, and never for a message given back", () => {
  const { trace, lines } = told();
  const agy = {};
  trace.bind(agy, undefined);
  trace.openTurn(agy, A);
  trace.endTurn(agy, { opener: A, outcome: "requeued", stopReason: undefined });
  trace.turnOutput(agy, used("of no turn"));
  trace.openTurn(agy, A);
  trace.retire(agy);
  trace.turnOutput(agy, used("agy exited"));
  trace.turnOutput(agy, used("again"));
  expect(lines().filter((line) => line.startsWith("used"))).toEqual(["used turn-2 agy exited"]);
});

test("what a turn used is told before the next message is given, however long it takes to read", async () => {
  const B = "5eed0000-0000-4000-8000-0000000000b2";
  const read = Promise.withResolvers<undefined>();
  const reading = Promise.withResolvers<undefined>();
  const scene = await interactionScene({
    readAgyUsage: (): Promise<undefined> => {
      reading.resolve(undefined);
      return read.promise;
    },
  });
  try {
    await firstTurn(scene);
    scene.prompts[0]?.resolve(END_TURN);
    await reading.promise;
    send(scene, B);
    await barrier(scene.agys[0]);
    expect(scene.prompts).toHaveLength(1);
    read.resolve(undefined);
    await waitUntil(() => scene.prompts.length === 2, "B given to agy");
  } finally {
    await closeScene(scene);
  }
  const lines = scene.seen.flatMap((seen) => {
    if (seen.kind === "frame") {
      return [];
    }
    return [lineOf(seen.fact)];
  });
  expect(lines.filter((line) => TURN_TO_TURN.test(line)).slice(0, UP_TO_NEXT)).toEqual([
    "input dispatched",
    "turn ended",
    "used turn-1 -",
    "input dispatched",
  ]);
});
