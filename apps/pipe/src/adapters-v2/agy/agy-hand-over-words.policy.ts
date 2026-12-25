/* What `agy` is told of the work a process before it still runs (`agy-hand-over.service.ts`). */

/** The message that has `agy` read what came: its pipe takes nothing else while it waits there. */
const WORD_CAME = "Background work reported. Its message is above.";

function stillRunningOf(names: readonly string[]): string {
  return `The model or effort was changed. The notice that all background tasks and subagents were stopped is wrong for these, which still run: ${names.join(", ")}. Do not start them again. Each task still writes its log file, and you get a message when it ends.`;
}

function endedWithAgyOf(names: readonly string[]): string {
  return `The process that ran these in the background ended unexpectedly, and they may have ended with it: ${names.join(", ")}. Check each before you rely on it.`;
}

export { endedWithAgyOf, stillRunningOf, WORD_CAME };
