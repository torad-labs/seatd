import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { resultOwnerOfFrame } from "../pipe/pipe-open-turn.policy.ts";

function assistantText(previous: string, message: unknown): string {
  if (!(isObject(message) && Array.isArray(message.content))) {
    return previous;
  }
  let text = previous;
  for (const block of message.content.filter(isObject)) {
    if (block.type === "tool_use") {
      text = "";
    }
    if (block.type === "text" && typeof block.text === "string") {
      text += block.text;
    }
  }
  return text;
}

/** Final assistant blocks supersede their deltas. A tool starts a new reply segment. */
function streamText(active: { text: string; partial: string }, event: unknown): void {
  if (!isObject(event)) {
    return;
  }
  if (
    event.type === "content_block_start" &&
    isObject(event.content_block) &&
    event.content_block.type === "tool_use"
  ) {
    active.text = "";
    active.partial = "";
  }
  if (
    event.type === "content_block_delta" &&
    isObject(event.delta) &&
    event.delta.type === "text_delta" &&
    typeof event.delta.text === "string"
  ) {
    active.partial += event.delta.text;
  }
}

/** The messages a line of an answer says it answers. Those that waited together get one answer, named by the last. */
function answeredBy({ user_message_uuids: all, user_message_uuid: last }: Fields): string[] {
  if (Array.isArray(all)) {
    return all.filter(isName);
  }
  return [last].filter(isName);
}

/** Whether a result is for another message than the one a turn opened with, and does not say it answers that one too. */
function isAnothersResult(frame: Fields, opener: string | null): boolean {
  const owner = resultOwnerOfFrame(frame);
  return owner !== undefined && owner !== opener && (opener === null || !answeredBy(frame).includes(opener));
}

export { answeredBy, assistantText, isAnothersResult, streamText };
