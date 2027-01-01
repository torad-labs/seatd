/*
 * The `agy` tool calls still open in a step, and which of them `agy`'s transcript means when it says a call went to
 * the background. The transcript gives that result no call id, only the task's name. Where the task's call is known
 * exactly (the turn drawer's record of it, or the launch witness's, `acp-task-lifecycle.service.ts`), that call is
 * the one, and no other. Where it is not, a command is settled only when it is the one command open, so nothing was
 * chosen: never by its title, its description, its age or its place. `agy` sends calls of one step in parallel, and
 * two open commands are left open until `agy` answers each itself. The one command open is the task's only once no
 * call of the turn is still to be announced: `agy` can say a command went to the
 * background before it announces that command, while another command of its step is the one open.
 * A workflow run is settled as a command is. `agy` describes its task by the call's own `Description`, so of several
 * open calls the one run described so is the task's, unless a command open with it reads the same.
 * The native scheduler describes one-shot timers and recurring crons differently, but both are `schedule` calls, told
 * apart by the call's own arguments; a result that names none of them closes none.
 */

function isScheduleDescription(description: string): boolean {
  return description.startsWith("Timer:") || description.startsWith("Cron:");
}

export { isScheduleDescription };
