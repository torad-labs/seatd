import { canBeTaskCall } from "./acp-open-tools.policy.ts";
import type { BackgroundCalls, OpenTool } from "./acp-turn-steer.types.ts";

/*
 * What a person's turn knows of the commands `agy` sent to the background whose call is not tied to their task. `agy`
 * keeps the person's `session/prompt` open while any of them runs, though it has replied, so the turn ends at its
 * reply whenever everything still open is one of them (`acp-turn-end.service.ts`).
 *
 * `agy`'s transcript names the task, never the call, and its two channels come in any order: the transcript can say a
 * command went to the background seconds before the ACP `tool_call` announces it, or while other calls of its step
 * are open. A task the launch witness ties to a call not announced yet waits for that call (`awaited`). A task tied to
 * no call (`untied`) is one of the turn's commands, without saying which. So the turn counts rather than chooses: it
 * ends when every call still open, and every call the transcript says the turn made that ACP has not announced yet,
 * can be one of those tasks. A real foreground command `agy` has not answered is a call too many, and holds the turn.
 */

function createBackgroundCalls(): BackgroundCalls {
  return { untied: new Set(), awaited: new Map(), announced: new Set(), callsMade: 0 };
}

function clearBackgroundCalls(calls: BackgroundCalls): void {
  calls.untied.clear();
  calls.awaited.clear();
  calls.announced.clear();
  calls.callsMade = 0;
}

/** True once ACP has announced as many calls as the transcript says the turn made: none is still to come. */
function isEveryCallAnnounced(calls: BackgroundCalls): boolean {
  return calls.announced.size >= calls.callsMade;
}

/**
 * True when everything still open in the turn is a command `agy` reports as a running background task. With no such
 * task untied or awaited, that is nothing open at all. Otherwise each open call must be one a task can be of, no more
 * of them than the untied tasks, and they with the calls still to be announced no more than all those tasks.
 */
function isOnlyBackgroundOpen(open: ReadonlyMap<string, OpenTool>, calls: BackgroundCalls): boolean {
  const untied = calls.untied.size;
  if (untied === 0 && calls.awaited.size === 0) {
    return open.size === 0;
  }
  if (open.size > untied || ![...open.values()].every(canBeTaskCall)) {
    return false;
  }
  const unannounced = Math.max(0, calls.callsMade - calls.announced.size);
  return open.size + unannounced <= untied + calls.awaited.size;
}

export { clearBackgroundCalls, createBackgroundCalls, isEveryCallAnnounced, isOnlyBackgroundOpen };
