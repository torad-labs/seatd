import { agyTaskOf } from "./acp-launch-witness.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { admitOwnMessage } from "./acp-scheduler.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { hasEndedWithin } from "./acp-subagent-cancel.service.ts";
import { timerOf } from "./acp-timer.service.ts";

/*
 * A Stop only `agy` can make: of a schedule it keeps, a workflow run, a subagent it names nowhere, and of a command
 * whose processes seatd-pipe cannot prove are its. `agy` is told that the person stopped the task and to end it with
 * its own tools, which spends one of its turns when it is in none. What it does with that is its own, so such a Stop is
 * made only once the row has ended, and a Stop that has waited its while says that `agy` was asked.
 */

/** How long `agy` may take to confirm the end of what it was asked to end: as long as a command's exit is watched for. */
const DEFAULT_STOP_CONFIRM_MS = 2000;
/** The origin of a message that has `agy` end a task, in the queue while no `agy` is open to be told at once. */
const STOP_ORIGIN = "seatd_stop";

function stopConfirmMsOf(state: AcpSessionState): number {
  return state.deps.stopConfirmMs ?? DEFAULT_STOP_CONFIRM_MS;
}

/** What `agy` is told of a task it knows by name, or by its call's until it told the task's own. */
function endingTask({
  taskId,
  description,
}: {
  readonly taskId: string;
  readonly description: string;
}): string {
  const name = agyTaskOf(taskId);
  return (
    `The user pressed Stop on the background task "${description}" (${name}). ` +
    `End it now with the manage_task tool, Action "kill", TaskId "${name}"; ` +
    'if no task has that id, find it with Action "list". Start nothing in its place.'
  );
}

/** What `agy` is told of a subagent, by its conversation where `agy` gave one. */
function endingSubagent({
  description,
  conversationId,
}: {
  readonly description: string;
  readonly conversationId?: string | undefined;
}): string {
  let how = "Find it with the manage_subagents tool and end that one alone.";
  if (conversationId !== undefined) {
    how = `End it now with the manage_subagents tool, Action "kill", ConversationIds ["${conversationId}"], and end no other.`;
  }
  // A reply with no words is an error to `agy`, which then calls the model again.
  return (
    `The user pressed Stop on the subagent "${description}". ${how} ` +
    "Start nothing in its place. Then go on with your work, or say in a few words that it was stopped."
  );
}

/** What `agy` is told of a command it left running in an earlier connection, which it may know under no name. */
function endingCommand(description: string): string {
  return (
    `The user pressed Stop on a command left running in the background: ${description}. ` +
    "Find its processes and end them. If you cannot tell which they are, ask the user before you end any."
  );
}

/** Has `agy` end a task: at once, or as the first thing it is told when none is open. */
function tellAgyToEnd(state: AcpSessionState, words: string): void {
  if (state.live === undefined) {
    admitOwnMessage(state, { kind: STOP_ORIGIN }, words);
  } else {
    state.live.connection.act(words);
  }
}

/** Whether the row of `taskId` ended soon after `make` was called. */
async function endsOnceMade(
  state: AcpSessionState,
  live: LiveSession,
  asked: { readonly taskId: string; make(): void },
): Promise<boolean> {
  const ended = live.drawer.taskEnds(asked.taskId);
  asked.make();
  return await hasEndedWithin(timerOf(state.deps), stopConfirmMsOf(state), ended);
}

export { endingCommand, endingSubagent, endingTask, endsOnceMade, stopConfirmMsOf, tellAgyToEnd };
