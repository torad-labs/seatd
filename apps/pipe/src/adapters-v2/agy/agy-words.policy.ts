import { parseJsonRecordLine, stringField } from "../../acp/acp-json.policy.ts";
import { parseSystemMessage, wakeupReportOf } from "../../acp/acp-wakeup-message.policy.ts";

/** A message that a task or a subagent ended with, as `agy` keeps it in the conversation's folder until it is read. */
interface AgyWord {
  readonly id: string;
  /** Whose it is: a task's name, or a subagent's conversation. */
  readonly name: string;
}

/**
 * What the message ends or reports, read as the line `agy` writes of it once it reads it; none for any other, and for
 * one that is still being written.
 */
function wordOf(text: string): AgyWord | undefined {
  const message = parseJsonRecordLine(text);
  const id = stringField(message, "id");
  const sender = stringField(message, "sender");
  const said = stringField(message, "content");
  if (id === undefined || sender === undefined || said === undefined) {
    return undefined;
  }
  const step = parseSystemMessage({ content: `[Message] sender=${sender} content=${said}` });
  if (step?.kind !== "wakeup_message") {
    return undefined;
  }
  const report = wakeupReportOf(step);
  if (report.kind === "exit" || report.kind === "report") {
    return { id, name: report.name };
  }
  return undefined;
}

export type { AgyWord };
export { wordOf };
