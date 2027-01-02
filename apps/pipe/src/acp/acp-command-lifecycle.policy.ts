import type { JsonRecord } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Claude Code's `command_lifecycle` frame, as the translators write it: where a message Desktop sent stands in the
 * program, under the uuid Desktop sent it with. The shape is the recorded corpus's
 * (`fixtures/desktop-cli-protocol/desktop-session.corpus.jsonl`): `command_uuid`, `state` and the program's own
 * `session_id`, the one `system/init` names. Desktop reads a frame only when `command_uuid` is a string and `state` one
 * it knows; on `queued` it holds a message sent from another session as accepted, and runs a Send now it parked for
 * that message. Only the two states the translators have a moment for are written; the rest are in
 * `fixtures/desktop-cli-protocol/acp-cli-frames.json`.
 */

/** `queued`: the message entered the program's queue. `started`: the program began the message's turn. */
type CommandLifecycleState = "queued" | "started";

function commandLifecycleFrame(
  sessionId: string,
  command: { readonly uuid: string; readonly state: CommandLifecycleState },
): JsonRecord {
  return wireObject([
    ["type", "command_lifecycle"],
    ["command_uuid", command.uuid],
    ["state", command.state],
    ["session_id", sessionId],
  ]);
}

/**
 * The uuid Desktop knows message `line` by, when Desktop sent it with one. A line `seatd`'s inbox delivered carries a
 * uuid Desktop never saw, and a line with none was given one by the translator: neither is Desktop's to be told of.
 */
function desktopCommandUuidOf(line: JsonRecord): string | undefined {
  if (line.seatdInbox === true) {
    return undefined;
  }
  return stringField(line, "uuid");
}

export type { CommandLifecycleState };
export { commandLifecycleFrame, desktopCommandUuidOf };
