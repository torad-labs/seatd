function stoppedByPersonOf(subagent: string, others: readonly string[]): string {
  const stopped = `The user pressed Stop on the subagent ${subagent}, and it has ended. Do not start it again unless the user asks.`;
  if (others.length === 0) {
    return stopped;
  }
  return `${stopped} These ran in the same process and were ended with it, as the user chose: ${others.join(", ")}.`;
}

/** The message that has `agy` act on what it was just told the person did (`AgyHandOver.act`). */
const PERSON_ACTED = "The user did something in Claude Desktop. What it was, and what to do, is above.";

export { PERSON_ACTED, stoppedByPersonOf };
