import { describeTokenRepository } from "./token.repository.contract.ts";
import { createTokenRepositoryMemory } from "./token.repository.memory.ts";

describeTokenRepository(() => createTokenRepositoryMemory());
