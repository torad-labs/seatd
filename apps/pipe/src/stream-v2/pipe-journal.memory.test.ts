import { expect, test } from "bun:test";
import { factBodyFromAdapterFact } from "@seatd/protocol/pipe-stream-v2";
import { type JournalContractOpenOptions, runPipeJournalContract } from "./pipe-journal.contract.ts";
import { createMemoryPipeJournal } from "./pipe-journal.memory.ts";

const THREE_OPENS = 3;

test("adapter lifecycle facts project at their committed prefix", () => {
  const journal = createMemoryPipeJournal({ source: "facts" });
  const add = (fact: string, payload: Record<string, unknown>): void => {
    const body = factBodyFromAdapterFact({
      id: fact,
      name: fact,
      generation: 1,
      revision: "v1",
      evidence: "protocol",
      parents: [],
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

runPipeJournalContract("memory", {
  open: (options?: JournalContractOpenOptions) => ({
    journal: createMemoryPipeJournal({
      source: options?.source ?? "mem-source",
      ...(options?.failAppend !== undefined && { failAppend: options.failAppend }),
    }),
  }),
});
