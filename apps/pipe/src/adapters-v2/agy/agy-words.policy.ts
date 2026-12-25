import { parseJsonRecordLine, stringField } from "../../acp/acp-json.policy.ts";
import forms from "../../acp/acp-wakeup-message-forms.json" with { type: "json" };

/** A message to the conversation, as `agy` keeps it in the conversation's folder. */
interface AgyWord {
  readonly id: string;
  /** A task's name, a subagent's conversation, or `system` for what `agy` itself says of one. */
  readonly sender: string;
  readonly content: string;
}

const SYSTEM = "system";
const STILL_RUNS = new RegExp(forms.taskStillRuns, "u");

/**
 * None for a message with no words, as the person's are kept, for a note that a command still runs, which asks nothing
 * of anybody, and for a message that is still being written.
 */
function wordOf(text: string): AgyWord | undefined {
  const message = parseJsonRecordLine(text);
  const id = stringField(message, "id");
  const sender = stringField(message, "sender");
  const content = stringField(message, "content");
  if (id === undefined || sender === undefined || content === undefined || STILL_RUNS.test(content)) {
    return undefined;
  }
  return { id, sender, content };
}

/**
 * Whether the message is of that task or subagent, whatever it says: a task's end, the prompt of a timer that fired, a
 * subagent's report, and what `agy` says of a subagent that failed or ended without one, which it names.
 */
function isWordOf(word: AgyWord, name: string): boolean {
  return word.sender === name || (word.sender === SYSTEM && word.content.includes(name));
}

export type { AgyWord };
export { isWordOf, wordOf };
