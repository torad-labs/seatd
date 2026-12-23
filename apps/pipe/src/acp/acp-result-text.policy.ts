/*
 * What a call answered, out of what `agy` 1.6.3 records of it. Around the answer `agy` writes the times of the call,
 * that a hook changed the call (seatd's own hook marks each command, `acp-launch-witness.policy.ts`) and, for a
 * command left running, what its model is to do next. All of that is for the model alone.
 */

const TIMES = /^(?:Created At:[^\r\n]*\r?\n)?(?:Completed At:[^\r\n]*\r?\n)?/u;
const CHANGED_BY_HOOK =
  /A pre-tool hook changed the arguments of this tool call before it ran\. Changed: CommandLine\.(?:\r?\n){0,2}/u;
const LAUNCH_MARK = /(?<=\nTask Description: )# seatd-launch [^\n]*\n/u;
const NEXT_FOR_MODEL = /\r?\nYOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS:[\s\S]*$/u;

/** The answer recorded as `content`; `isRunning` while its command still runs. */
function resultTextOf(content: string, isRunning = false): string {
  const answer = content.replace(TIMES, "").replace(CHANGED_BY_HOOK, "");
  if (isRunning) {
    return answer.replace(LAUNCH_MARK, "").replace(NEXT_FOR_MODEL, "");
  }
  return answer;
}

export { resultTextOf };
