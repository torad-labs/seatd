import type { JsonRecord } from "../../acp/acp-json.types.ts";

/* What `agy` is told of the work a process before it still runs (`agy-hand-over.service.ts`). */

/** The message that has `agy` read what came: its pipe takes nothing else while it waits there. */
const WORD_CAME = "Background work reported. Its message is above.";
/** The same, for an `agy` that waits in its `Stop` hook. */
const READS_ON: JsonRecord = { decision: "continue", reason: WORD_CAME };
/** The result of a subagent whose process ended. */
const ENDED_WITH_AGY = "The process that ran this subagent ended unexpectedly, and the subagent with it.";

function stillRunningOf(names: readonly string[]): string {
  return `The session's settings were changed, so agy was started again. The notice that all background tasks and subagents were stopped is wrong for these, which still run: ${names.join(", ")}. Do not start them again. Each task still writes its log file, and you get a message when it ends.`;
}

function endedWithAgyOf(names: readonly string[]): string {
  return `The process that ran these in the background ended unexpectedly, and they may have ended with it: ${names.join(", ")}. Check each before you rely on it.`;
}

/** The message that has `agy` act on what it was just told the person did (`AgyHandOver.act`). */
const PERSON_ACTED = "The user did something in Claude Desktop. What it was, and what to do, is above.";

export { ENDED_WITH_AGY, endedWithAgyOf, PERSON_ACTED, READS_ON, stillRunningOf, WORD_CAME };
