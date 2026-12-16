import { parseJsonRecordLine, stringField } from "./acp-json.policy.ts";

/*
 * Which `agy` subagent transcript quotes a spawn's prompt, and when two prompts cannot be told apart by that. A
 * transcript's head is matched by the first words of the prompt, so two spawns whose prompts agree in those words
 * match the same transcripts: the match then says nothing of which spawn a transcript is.
 */

const PROMPT_MATCH_PREFIX_LEN = 80;

/** The words of a prompt a transcript's head is matched by: two prompts alike in these cannot be told apart. */
function promptNeedleOf(prompt: string): string {
  return prompt.trim().slice(0, PROMPT_MATCH_PREFIX_LEN);
}

/** Whether the beginning of an `agy` transcript belongs to the given `invoke_subagent` prompt. */
function isTranscriptForPrompt(jsonlHead: string, prompt: string, parentSessionId?: string): boolean {
  const needle = promptNeedleOf(prompt);
  if (needle.length === 0) {
    return false;
  }
  const hasParentFilter = parentSessionId !== undefined && parentSessionId.length > 0;
  for (const rawLine of jsonlHead.split("\n")) {
    const record = parseJsonRecordLine(rawLine);
    const kind = stringField(record, "type");
    if (kind === "USER_INPUT" || kind === "SYSTEM_MESSAGE") {
      const content = stringField(record, "content") ?? "";
      const hasSenderMismatch =
        kind === "SYSTEM_MESSAGE" &&
        hasParentFilter &&
        content.includes("sender=") &&
        !content.includes(`sender=${parentSessionId}`);
      if (!hasSenderMismatch && content.includes(needle)) {
        return true;
      }
    }
  }
  return false;
}

export { isTranscriptForPrompt, promptNeedleOf };
