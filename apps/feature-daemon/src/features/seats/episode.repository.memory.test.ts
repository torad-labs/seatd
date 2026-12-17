import { runEpisodeRepositoryContract } from "./episode.repository.contract.ts";
import { createEpisodeRepositoryMemory } from "./episode.repository.memory.ts";
import { runOpenEpisodesContract } from "./episode-open.contract.ts";

runEpisodeRepositoryContract("the memory episode repository", createEpisodeRepositoryMemory);
runOpenEpisodesContract("the memory episode repository", createEpisodeRepositoryMemory);
