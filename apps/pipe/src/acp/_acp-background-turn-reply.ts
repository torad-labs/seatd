import type { Play } from "./_acp-background-turn-checks.ts";
import type { TurnScript } from "./_acp-background-turn-model.ts";
import { updateEnvelope } from "./_acp-fake.ts";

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

/** ACP streams the reply's text, if it has any. */
function streamReply(play: Play): void {
  const text = replyTextOf(play.script);
  if (text.length > 0) {
    play.world.agy.emit(
      updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
    );
  }
}

/** How many times Desktop was shown the reply's text in a message of `agy`'s. */
function replyDrawings(play: Play): number {
  return play.world.harness.emitted.filter(
    (line) => line.type === "assistant" && JSON.stringify(line).includes(REPLY),
  ).length;
}

/** How many times Desktop may show the reply, at least and at most. */
interface Showings {
  readonly least: number;
  readonly most: number;
}

/**
 * How many times Desktop should show the reply: never when it has no text, else once. ACP's copies of a reply come
 * before anything new, so a copy is never shown; but once ACP showed a thought or a call after the reply, the same
 * words again may be `agy` saying them anew, and may be shown once more each.
 */
function replyShowingsOf(script: TurnScript): Showings {
  if (replyTextOf(script).length === 0) {
    return { least: 0, most: 0 };
  }
  let most = 1;
  let isAfterNew = false;
  for (const line of script.lateLines) {
    if (line === "repeat" && isAfterNew) {
      most += 1;
    }
    isAfterNew = isAfterNew || line === "thought" || line === "unrecorded";
  }
  return { least: 1, most };
}

export { replyDrawings, replyShowingsOf, replyTextOf, streamReply };
