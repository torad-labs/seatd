import { expect, test } from "bun:test";
import { factBodyFromAdapterFact } from "@seatd/protocol/pipe-stream-v2-facts";
import { type JournalContractOpenOptions, runPipeJournalContract } from "./pipe-journal.contract.ts";
import { createMemoryPipeJournal } from "./pipe-journal.memory.ts";

const THREE_OPENS = 3;

test("snapshots close the right generation's task only at a committed end citing its start", () => {
  const journal = createMemoryPipeJournal({ source: "facts" });
  const add = (
    name: string,
    payload: Record<string, unknown>,
    options: { id?: string; generation?: number; parents?: string[] } = {},
  ): void => {
    const { id = name, generation = 1, parents = [] } = options;
    const body = factBodyFromAdapterFact({
      id,
      name,
      generation,
      revision: "v1",
      evidence: "protocol",
      parents,
      payload,
    });
    expect(journal.append(body, { child: 1 }).ok, id).toBe(true);
  };
  const prompt = { prompt: "ask", native: "request", call: "tool", kind: "question" };
  add("turnOpened", { turn: "turn", opener: null });
  add("promptOpened", { ...prompt, owner: "operator" });
  const job = { task: "job", kind: "background", parent: "turn", owner: "operator" };
  add("taskStarted", job);
  add("promptSettled", { ...prompt, outcome: "answered", actor: "operator" });
  add("taskEnded", { task: "job", status: "stopped" }, { parents: ["taskStarted"] });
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

  // A new task using the same name is not closed by a late end of its predecessor.
  add("taskStarted", job, { id: "started" });
  const done = { task: "job", status: "succeeded" };
  add("taskEnded", done, { id: "other", parents: ["unrelated"], generation: 2 });
  add("taskEnded", done, { id: "stale", parents: ["taskStarted"], generation: 2 });
  const before = journal.identity().lastSeq;
  add("taskEnded", done, { id: "finished", parents: ["started"], generation: 2 });
  expect(journal.snapshotAt(before).tasks).toMatchObject([{ id: "job", generation: 1 }]);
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
