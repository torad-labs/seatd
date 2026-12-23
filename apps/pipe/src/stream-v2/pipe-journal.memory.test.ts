import { expect, test } from "bun:test";
import { factBodyFromAdapterFact } from "@seatd/protocol/pipe-stream-v2-facts";
import { type JournalContractOpenOptions, runPipeJournalContract } from "./pipe-journal.contract.ts";
import { createMemoryPipeJournal } from "./pipe-journal.memory.ts";

const THREE_OPENS = 3;

test("adapter lifecycle facts project at their committed prefix", () => {
  const journal = createMemoryPipeJournal({ source: "facts" });
  const add = (fact: string, payload: Record<string, unknown>): void => {
    const parents: string[] = [];
    if (fact === "taskEnded") {
      parents.push("taskStarted");
    }
    const body = factBodyFromAdapterFact({
      id: fact,
      name: fact,
      generation: 1,
      revision: "v1",
      evidence: "protocol",
      parents,
      payload,
    });
    expect(journal.append(body, { child: 1 }).ok).toBe(true);
  };
  const prompt = { prompt: "ask", native: "request", call: "tool", kind: "question" };
  add("turnOpened", { turn: "turn", opener: null });
  add("promptOpened", { ...prompt, owner: "operator" });
  add("taskStarted", { task: "job", kind: "background", parent: "turn", owner: "operator" });
  add("promptSettled", { ...prompt, outcome: "answered", actor: "operator" });
  add("taskEnded", { task: "job", status: "stopped" });
  add("turnEnded", {
    turn: "turn",
    opener: null,
    contributors: [],
    unconfirmed: [],
    status: "succeeded",
    reply: "done",
  });
  expect(journal.snapshotAt(THREE_OPENS)).toMatchObject({
    turns: [{ id: "turn" }],
    prompts: [{ id: "ask" }],
    tasks: [{ id: "job" }],
  });
  expect(journal.snapshotAt()).toMatchObject({ turns: [], prompts: [], tasks: [] });
});

test("a later generation can close only the task whose start it cites", () => {
  const journal = createMemoryPipeJournal({ source: "tasks" });
  const common = { revision: "1", evidence: "protocol" } as const;
  const start = factBodyFromAdapterFact({
    ...common,
    id: "started",
    generation: 1,
    parents: [],
    name: "taskStarted",
    payload: { task: "job", kind: "background", parent: "turn", owner: "operator" },
  });
  const end = factBodyFromAdapterFact({
    ...common,
    id: "finished",
    generation: 2,
    parents: ["started"],
    name: "taskEnded",
    payload: { task: "job", status: "succeeded" },
  });
  expect(journal.append(start).ok).toBe(true);
  expect(journal.append({ ...end, factId: "other", parents: ["unrelated"] }).ok).toBe(true);
  expect(journal.append(end).ok).toBe(true);
  expect(journal.snapshotAt(2).tasks).toMatchObject([{ id: "job", generation: 1 }]);
  expect(journal.snapshotAt().tasks).toEqual([]);
});

runPipeJournalContract("memory", {
  open: (options?: JournalContractOpenOptions) => ({
    journal: createMemoryPipeJournal({
      source: options?.source ?? "mem-source",
      ...(options?.failAppend !== undefined && { failAppend: options.failAppend }),
    }),
  }),
});
