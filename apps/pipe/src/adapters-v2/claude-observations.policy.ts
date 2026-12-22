import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";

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

export { assistantText, streamText };
