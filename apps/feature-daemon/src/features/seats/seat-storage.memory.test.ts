import { createJournalRepositoryMemory } from "#kernel/journal.repository.memory.ts";
import { createEpisodeRepositoryMemory } from "./episode.repository.memory.ts";
import { runSeatStorageContract } from "./seat-storage.contract.ts";
import { createSeatStorageMemory } from "./seat-storage.memory.ts";

/** What the journal's clock reads, in ms. */
const JOURNAL_CLOCK_MS = 2000;

runSeatStorageContract("the memory seat storage", () => {
  const episodes = createEpisodeRepositoryMemory();
  const journal = createJournalRepositoryMemory({ now: () => JOURNAL_CLOCK_MS });
  return {
    storage: createSeatStorageMemory({ covers: [episodes, journal] }),
    episodes,
    journal,
  };
});
