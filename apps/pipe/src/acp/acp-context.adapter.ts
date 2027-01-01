import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";

import type { TaskPrinted } from "./acp-context.types.ts";

/*
 * Bun-native reads behind `get_context_usage` on `seatd-pipe --agy`: the head of `agy`'s transcript, `agy`'s MCP
 * catalog (`~/.gemini/antigravity-cli/mcp/<server>/<tool>.json`), the rule files `agy` loads itself, and each
 * conversation's measured baseline under `<config>/sessions/acp-context-<agySessionId>.json`.
 */

/** What Claude Code gives of a task's output at most. */
const TASK_LOG_TAIL_BYTES = 8192;
const CUT_CHARACTER = /^\uFFFD+/u;

const decoder = new TextDecoder();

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

export { readAgyTaskLog };
