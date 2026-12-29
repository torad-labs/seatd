import { journalSeqOf } from "./_journal-seq.ts";
import { runJournalPruneContract } from "./journal.repository.contract.ts";
import { createJournalRepositoryMemory } from "./journal.repository.memory.ts";

runJournalPruneContract("the memory journal", {
  create: (now: () => number) => createJournalRepositoryMemory({ now }),
  start: journalSeqOf(0),
});
