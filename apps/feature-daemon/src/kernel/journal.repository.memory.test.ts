import { runJournalPruneContract } from "./journal.repository.contract.ts";
import { createJournalRepositoryMemory } from "./journal.repository.memory.ts";
import type { JournalSeq } from "./journal.repository.ts";

function isStart(value: number): value is JournalSeq {
  return value === 0;
}

const START = 0;
if (!isStart(START)) {
  throw new Error("the start of the journal is not a journal position");
}

runJournalPruneContract("the memory journal", {
  create: (now: () => number) => createJournalRepositoryMemory({ now }),
  start: START,
});
