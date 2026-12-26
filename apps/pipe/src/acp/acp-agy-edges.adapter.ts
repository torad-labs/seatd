import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import type { AcpSessionDeps, TurnUsage } from "./acp.types.ts";
import {
  readAgyCatalog,
  readAgyRuleFiles,
  readAgyTaskLog,
  readAgyTranscriptHead,
  readAgyTranscriptUsage,
} from "./acp-context.adapter.ts";
import type {
  AgyCatalogServer,
  AgyTranscriptHead,
  MemoryFileText,
  TaskPrinted,
} from "./acp-context.types.ts";
import { readClaudeMemory } from "./acp-memory.adapter.ts";
import { createSubagentWatchPort } from "./acp-subagent-watch.adapter.ts";
import { createWakeupWatchPort } from "./acp-wakeup-watch.adapter.ts";

/** What the session reads of `agy`'s own files: its transcripts, MCP catalog, rule files and wake-ups. */
function agyEdgesOf(options: {
  /** The folder the session works in, read each time its files are. */
  readonly files: { readonly cwd: string };
  readonly agy: AgyState;
  readonly configDir: string | undefined;
  readonly canSeeWrites?: boolean;
}): Partial<AcpSessionDeps> {
  const { files, agy, configDir, canSeeWrites } = options;
  return {
    readAgyUsage: (id: string): Promise<TurnUsage | undefined> => readAgyTranscriptUsage(agy, id),
    readAgyTranscriptHead: (id: string): Promise<AgyTranscriptHead | undefined> =>
      readAgyTranscriptHead(agy, id),
    readAgyCatalog: (
      names: readonly string[],
      reading?: { readonly isDescribed: boolean },
    ): Promise<readonly AgyCatalogServer[]> => readAgyCatalog(agy, names, reading),
    readAgyRuleFiles: (): Promise<readonly MemoryFileText[]> => readAgyRuleFiles(agy, files.cwd),
    readAgyTaskLog: (task: string): Promise<TaskPrinted | undefined> => readAgyTaskLog(agy, task),
    readClaudeMemory: (): Promise<readonly MemoryFileText[]> =>
      readClaudeMemory({ cwd: files.cwd, configDir, home: Bun.env.HOME }),
    subagentWatch: createSubagentWatchPort(agy, { canSeeWrites: canSeeWrites === true }),
    wakeupWatch: createWakeupWatchPort(agy),
  };
}

export { agyEdgesOf };
