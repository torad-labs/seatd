/*
 * Which Desktop control requests wait in the session's queue, and which of those a later message keeps its place
 * behind. The rule: nothing that is only waiting for the running turn to end holds a person's message that could join
 * that turn, and a request this session does not serve is refused at once, whatever the session is doing.
 *
 * Answered at once, never queued (`acp-session-immediate.service.ts`, and `answersNow` here): every request whose
 * answer depends on nothing a turn changes. That is a request `agy` cannot serve (refused `unsupported_request` with
 * its reason), one with nothing to do on `agy` (`NOTHING_TO_DO`, answered done), `rewind_files` (there are no
 * checkpoints), and Send now (`update_queued_message`). Waiting for a turn to end would only delay the answer and,
 * at the head of the queue, hold every message behind it.
 *
 * Queued, and a later message may join the running turn ahead of it, because it does not change what that turn's
 * `agy` works with:
 * - `initialize` while a turn runs: the servers it names reach `agy` when the queue reaches it, and a message steered
 *   into the running turn is read by the same `agy` the turn already uses;
 * - `rename_session`: a title has no order with messages;
 * - `get_settings`, `mcp_status`, `get_context_usage` before `agy` is open: they read, and change nothing.
 *
 * Queued, and a later message keeps its place behind it (`KEEPS_ORDER`): a change the person made before writing the
 * message, which the message is written for. These are queued only while no `agy` is open (with one open they apply
 * at once, mid-turn included); a turn can still run then, when `agy` is opened again inside it after it was lost:
 * - `set_model` and `apply_flag_settings`: a message written after a change of model or effort goes to the model
 *   chosen, as the launcher's own switch holds it (`pipe-model-switch-wait.service.ts`);
 * - `mcp_set_servers`, `set_mcp_servers`, `mcp_reconnect`: a message written after the servers changed may use them.
 * A change of permission mode waiting for an earlier message keeps its order too (`scheduleMode`), and one at the head
 * of the queue starts at once while a turn runs (`releaseReadyModes`).
 */

/** Requests the session serves from its queue, in their turn (`handleQueuedControl`). */
const SERVED_IN_QUEUE: ReadonlySet<string> = new Set([
  "initialize",
  "get_settings",
  "set_model",
  "apply_flag_settings",
  "mcp_set_servers",
  "set_mcp_servers",
  "mcp_reconnect",
  "mcp_status",
  "get_context_usage",
  "rename_session",
]);

/** Queued requests a later message keeps its place behind. */
const KEEPS_ORDER: ReadonlySet<string> = new Set([
  "set_model",
  "apply_flag_settings",
  "mcp_set_servers",
  "set_mcp_servers",
  "mcp_reconnect",
]);

/** Whether the request is answered as soon as it is read, rather than queued. */
function answersNow(subtype: string | undefined): boolean {
  return !SERVED_IN_QUEUE.has(subtype ?? "");
}

/** Whether a queued request holds the messages behind it out of a running turn. */
function keepsOrderWithMessages(subtype: string | undefined): boolean {
  return KEEPS_ORDER.has(subtype ?? "");
}

export { answersNow, keepsOrderWithMessages };
