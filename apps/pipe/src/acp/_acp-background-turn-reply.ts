import type { Play } from "./_acp-background-turn-checks.ts";
import type { TurnScript } from "./_acp-background-turn-model.ts";
import { updateOf } from "./_acp-fake-connection.ts";

/*
 * The reply of a played turn of the background-turn model (`_acp-background-turn-run.ts`): its text, or none when
 * `agy` ends its last step in silence while its background work runs, and how often Desktop showed it.
 */

const REPLY = "Started; I will report when it ends.";
type ReplyText = "" | typeof REPLY;

/** The reply's text: none when `agy` ends its step in silence while its background work runs. */
function replyTextOf(script: TurnScript): ReplyText {
  if (script.isReplyEmpty) {
    return "";
  }
  return REPLY;
}

/** The driver streams the reply's text, if it has any. */
function streamReply(play: Play): void {
  const text = replyTextOf(play.script);
  if (text.length > 0) {
    play.world.agy.emit(updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
  }
}

/** How many times Desktop was shown the reply's text in a message of `agy`'s. */
function replyDrawings(play: Play): number {
  return play.world.harness.emitted.filter(
    (line) => line.type === "assistant" && JSON.stringify(line).includes(REPLY),
  ).length;
}

/**
 * How many times Desktop should show the reply: never when it has no text, else once, the driver's copy of it never.
 */
function replyShowingsOf(script: TurnScript): number {
  return Number(replyTextOf(script).length > 0);
}

export { replyDrawings, replyShowingsOf, replyTextOf, streamReply };
