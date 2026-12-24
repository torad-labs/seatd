import { runEpisodeRepositoryContract } from "./episode.repository.contract.ts";
import { createEpisodeRepositoryMemory } from "./episode.repository.memory.ts";

runEpisodeRepositoryContract("the memory episode repository", createEpisodeRepositoryMemory);
