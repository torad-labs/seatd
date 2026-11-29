import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * ACP `session/prompt` content for `seatd-pipe --acp`: converts Desktop message content (text, images when the agent
 * takes them, and a plain-text document's text) into ACP prompt blocks, an attachment it cannot pass becoming a note
 * that says so, and wraps the bridge's own guidance (MCP guide, servers kept off, memory) as a prompt prefix.
 */

/** Wraps the bridge's appended system prompt into a prompt prefix for a fresh `agy` session without native append. */
function bridgeGuidanceBlockOf(guidance: string): JsonRecord {
  return {
    type: "text",
    text: `<bridge_instructions>\n${guidance.trim()}\n</bridge_instructions>\n\n`,
  };
}

/** A note in place of an attachment `agy` cannot be given, so neither it nor the person is left guessing. */
function unsentNoteOf(what: string): JsonRecord {
  return {
    type: "text",
    text: `[The user attached ${what} in Claude Desktop; this agent could not be given it. Ask for it as text if you need it.]`,
  };
}

function titleOf(entry: JsonRecord): string {
  const title = stringField(entry, "title");
  if (title === undefined || title.length === 0) {
    return "";
  }
  return ` "${title}"`;
}

/** A Desktop `document` block: a plain-text document's text itself, any other kind as a note naming it. */
function documentBlockOf(entry: JsonRecord): JsonRecord {
  const source = recordField(entry, "source");
  const text = stringField(source, "data");
  if (stringField(source, "type") === "text" && text !== undefined) {
    return { type: "text", text: `[Attached document${titleOf(entry)}]\n${text}` };
  }
  const mediaType = stringField(source, "media_type") ?? "a file";
  return unsentNoteOf(`a document${titleOf(entry)} (${mediaType})`);
}

function imageBlockOf(entry: JsonRecord, canTakeImages: boolean): JsonRecord {
  const source = recordField(entry, "source");
  const encoded = stringField(source, "data");
  if (!canTakeImages || encoded === undefined) {
    return unsentNoteOf(
      `an image (${stringField(source, "media_type") ?? stringField(source, "type") ?? "image"})`,
    );
  }
  return { type: "image", mimeType: stringField(source, "media_type") ?? "image/png", data: encoded };
}

function promptBlockOf(entry: JsonRecord, canTakeImages: boolean): JsonRecord | undefined {
  const kind = stringField(entry, "type");
  if (kind === "text") {
    return { type: "text", text: stringField(entry, "text") ?? "" };
  }
  if (kind === "image") {
    return imageBlockOf(entry, canTakeImages);
  }
  if (kind === "document") {
    return documentBlockOf(entry);
  }
  return undefined;
}

/** Converts Desktop message content into ACP `session/prompt` content blocks. */
function promptBlocksOf(
  content: JsonValue | undefined,
  options: { readonly canTakeImages: boolean },
): JsonRecord[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  if (!Array.isArray(content)) {
    return [{ type: "text", text: "" }];
  }
  const blocks: JsonRecord[] = [];
  for (const entry of arrayField({ content }, "content").filter(isJsonRecord)) {
    const block = promptBlockOf(entry, options.canTakeImages);
    if (block !== undefined) {
      blocks.push(block);
    }
  }
  return blocks;
}

export { bridgeGuidanceBlockOf, promptBlocksOf };
