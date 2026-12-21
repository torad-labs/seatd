import { type JournalContractOpenOptions, runPipeJournalContract } from "./pipe-journal.contract.ts";
import { createMemoryPipeJournal } from "./pipe-journal.memory.ts";

runPipeJournalContract("memory", {
  open: (options?: JournalContractOpenOptions) => ({
    journal: createMemoryPipeJournal({
      source: options?.source ?? "mem-source",
      ...(options?.failAppend !== undefined && { failAppend: options.failAppend }),
    }),
  }),
});
