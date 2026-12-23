import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import type { AcpSessionDeps, TurnUsage } from "./acp.types.ts";
import {
  readAgyCatalog,
  readAgyRuleFiles,
  readAgyTranscriptHead,
  readAgyTranscriptUsage,
} from "./acp-context.adapter.ts";
import type { AgyCatalogServer, AgyTranscriptHead, MemoryFileText } from "./acp-context.types.ts";
import { readClaudeMemory } from "./acp-memory.adapter.ts";
import { createSubagentWatchPort } from "./acp-subagent-watch.adapter.ts";
import { createWakeupWatchPort } from "./acp-wakeup-watch.adapter.ts";

/** What only the default `agy` has: its transcripts, MCP catalog and rule files, the gateway's models, steering. */
function agyEdgesOf(options: {
  readonly cwd: string;
  readonly agy: AgyState;
  readonly configDir: string | undefined;
  readonly canSeeWrites?: boolean;
}): Partial<AcpSessionDeps> {
  const { cwd, agy, configDir, canSeeWrites } = options;
  let catalog: Pick<AcpSessionDeps, "readAgyCatalog"> = {};
  if (agy.canRead) {
    catalog = {
      readAgyCatalog: (
        names: readonly string[],
        reading?: { readonly isDescribed: boolean },
      ): Promise<readonly AgyCatalogServer[]> => readAgyCatalog(agy, names, reading),
    };
  }
  return {
    readAgyUsage: (id: string): Promise<TurnUsage | undefined> => readAgyTranscriptUsage(agy, id),
    readAgyTranscriptHead: (id: string): Promise<AgyTranscriptHead | undefined> =>
      readAgyTranscriptHead(agy, id),
    ...catalog,
    readAgyRuleFiles: (): Promise<readonly MemoryFileText[]> => readAgyRuleFiles(agy, cwd),
    readClaudeMemory: (): Promise<readonly MemoryFileText[]> =>
      readClaudeMemory({ cwd, configDir, home: Bun.env.HOME, agy }),
    subagentWatch: createSubagentWatchPort(agy, { canSeeWrites: canSeeWrites === true }),
    wakeupWatch: createWakeupWatchPort(agy),
    canSteerTurns: true,
    canRetryAgyDrops: true,
  };
}

export { agyEdgesOf };
