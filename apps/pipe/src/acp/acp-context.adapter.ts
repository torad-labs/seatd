import type { AgyState, CatalogToolFile } from "../adapters/agy-state/agy-state.adapter.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import type { TurnUsage } from "./acp.types.ts";
import type {
  AgyCatalogServer,
  AgyCatalogTool,
  AgyTranscriptHead,
  ContextBaselineStore,
  MemoryFileText,
  TaskPrinted,
} from "./acp-context.types.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import { isJsonRecord, numberField, stringField } from "./acp-json.policy.ts";
import { agyCatalogNameOf } from "./acp-mcp-status.policy.ts";
import { isInsideFolder } from "./acp-memory.policy.ts";
import { parseAgyTranscriptHead, parseAgyTranscriptUsage } from "./acp-transcript.policy.ts";

/*
 * Bun-native reads behind `get_context_usage` on `seatd-pipe --agy`: the head of `agy`'s transcript, `agy`'s MCP
 * catalog (`~/.gemini/antigravity-cli/mcp/<server>/<tool>.json`), the rule files `agy` loads itself, and each
 * conversation's measured baseline under `<config>/sessions/acp-context-<agySessionId>.json`.
 */

const TRANSCRIPT_HEAD_BYTES = 65_536;
/** What Claude Code gives of a task's output at most. */
const TASK_LOG_TAIL_BYTES = 8192;
const CUT_CHARACTER = /^\uFFFD+/u;
const MAX_RULE_FILE_BYTES = 262_144;
const MAX_BASELINE_BYTES = 4096;
const SAFE_ID_PATTERN = /[^a-zA-Z0-9._-]/gu;
const UNREADABLE_FILE_CODES = new Set(["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "EPERM"]);
const decoder = new TextDecoder();

async function readAgyTranscriptHead(
  agy: AgyState,
  agySessionId: string,
): Promise<AgyTranscriptHead | undefined> {
  const slice = await agy.readTranscript(agySessionId, { head: TRANSCRIPT_HEAD_BYTES });
  if (slice !== undefined) {
    return parseAgyTranscriptHead(decoder.decode(slice.bytes));
  }
  return undefined;
}

async function readAgyTranscriptUsage(agy: AgyState, agySessionId: string): Promise<TurnUsage | undefined> {
  const slice = await agy.readTranscript(agySessionId, { tail: TRANSCRIPT_HEAD_BYTES });
  if (slice !== undefined) {
    return parseAgyTranscriptUsage(decoder.decode(slice.bytes));
  }
  return undefined;
}

/** The end of what `agy` logged of its task; nothing when it logged none. */
async function readAgyTaskLog(agy: AgyState, task: string): Promise<TaskPrinted | undefined> {
  const slice = await agy.readTaskLogTail(task, TASK_LOG_TAIL_BYTES);
  if (slice === undefined) {
    return undefined;
  }
  // The cut may fall inside a character, whose rest is left out.
  const tail = decoder.decode(slice.bytes).replace(CUT_CHARACTER, "");
  return { tail, bytes: slice.from + slice.bytes.length };
}

function catalogToolOf(entry: CatalogToolFile): AgyCatalogTool {
  const { name, size: bytes } = entry;
  if (entry.text !== undefined) {
    try {
      const parsed: unknown = JSON.parse(entry.text);
      if (isJsonRecord(parsed)) {
        return { name, bytes, description: stringField(parsed, "description") };
      }
    } catch (error: unknown) {
      // A catalog entry being written still has its name and size.
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
    }
  }
  return { name, bytes };
}

async function readCatalogServer(
  agy: AgyState,
  name: string,
  isDescribed: boolean,
): Promise<AgyCatalogServer | undefined> {
  const catalog = await agy.readCatalog(agyCatalogNameOf(name), isDescribed);
  if (catalog === undefined) {
    return undefined;
  }
  const { tools, mtimeMs } = catalog;
  return {
    name,
    writtenAtMs: tools.reduce((newest, tool) => Math.max(newest, tool.mtimeMs), mtimeMs),
    tools: tools.map(catalogToolOf).sort((left, right) => left.name.localeCompare(right.name)),
  };
}

async function readAgyCatalog(
  agy: AgyState,
  names: readonly string[],
  options: { readonly isDescribed: boolean } = { isDescribed: true },
): Promise<readonly AgyCatalogServer[]> {
  const namesToRead = [...new Set(names)].filter((name) => name.length > 0);
  const servers = await Promise.all(
    namesToRead.map((name) => readCatalogServer(agy, name, options.isDescribed)),
  );
  return servers.filter((server) => server !== undefined);
}

async function readText(path: string, maxBytes: number): Promise<string | undefined> {
  try {
    const file = Bun.file(path);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) {
      return undefined;
    }
    return await file.slice(0, maxBytes).text();
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code !== undefined && UNREADABLE_FILE_CODES.has(code)) {
      return undefined;
    }
    throw error;
  }
}

async function readProjectRule(
  agy: AgyState,
  path: string,
  realCwd: string,
): Promise<MemoryFileText | undefined> {
  const real = await agy.resolveOutside(path);
  if (real === undefined || !isInsideFolder(real, realCwd)) {
    return undefined;
  }
  const text = await readText(real, MAX_RULE_FILE_BYTES);
  if (text !== undefined && text.trim().length > 0) {
    return { path, type: "Project", text };
  }
  return undefined;
}

async function readAgyRuleFiles(agy: AgyState, cwd: string): Promise<readonly MemoryFileText[]> {
  const realCwd = (await realPathOf(cwd)) ?? cwd;
  const [agents, gemini, userGemini, userAgents] = await Promise.all([
    readProjectRule(agy, `${cwd}/AGENTS.md`, realCwd),
    readProjectRule(agy, `${cwd}/GEMINI.md`, realCwd),
    agy.readRule("GEMINI.md"),
    agy.readRule("AGENTS.md"),
  ]);
  const files: MemoryFileText[] = [agents, gemini].filter((file) => file !== undefined);
  for (const file of [userGemini, userAgents]) {
    if (file !== undefined && file.text.trim().length > 0) {
      files.push({ ...file, type: "User" });
    }
  }
  return files;
}

function createContextBaselineStore(sessionsDir: string | undefined): ContextBaselineStore {
  const pathOf = (agySessionId: string): string =>
    `${sessionsDir}/acp-context-${agySessionId.replace(SAFE_ID_PATTERN, "_")}.json`;
  return {
    read: async (agySessionId: string): Promise<number | undefined> => {
      if (sessionsDir === undefined || agySessionId.length === 0) {
        return undefined;
      }
      const text = await readText(pathOf(agySessionId), MAX_BASELINE_BYTES);
      try {
        const parsed: unknown = JSON.parse(text ?? "null");
        if (isJsonRecord(parsed)) {
          return numberField(parsed, "baselineTokens");
        }
      } catch (error: unknown) {
        if (error instanceof SyntaxError) {
          return undefined;
        }
        throw error;
      }
      return undefined;
    },
    write: (agySessionId: string, tokens: number): Promise<void> => {
      if (sessionsDir === undefined || agySessionId.length === 0) {
        return Promise.resolve();
      }
      try {
        replacePrivateFileSync(
          pathOf(agySessionId),
          JSON.stringify({ agySessionId, baselineTokens: tokens }),
        );
      } catch (error: unknown) {
        // A baseline that cannot be kept is measured again from the transcript head.
        process.stderr.write(
          `seatd-pipe: could not save context baseline for ${agySessionId}: ${describeError(error)}\n`,
        );
      }
      return Promise.resolve();
    },
  };
}

export {
  createContextBaselineStore,
  readAgyCatalog,
  readAgyRuleFiles,
  readAgyTaskLog,
  readAgyTranscriptHead,
  readAgyTranscriptUsage,
};
