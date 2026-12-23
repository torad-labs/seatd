import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * What a Desktop message says, as the text `agy` is given: its text, a plain-text document's text, an image as the
 * file it is kept in, and an attachment that cannot be passed as a note that says so.
 */

/** A note in place of an attachment `agy` cannot be given, so neither it nor the person is left guessing. */
function unsentNoteOf(what: string): JsonRecord {
  return {
    type: "text",
    text: `\n[The user attached ${what} in Claude Desktop; this agent could not be given it. Ask for it as text if you need it.]\n`,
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
    return { type: "text", text: `\n[Attached document${titleOf(entry)}]\n${text}\n` };
  }
  const mediaType = stringField(source, "media_type") ?? "a file";
  return unsentNoteOf(`a document${titleOf(entry)} (${mediaType})`);
}

/** An image `agy` reads from a file: `save` keeps it in one and answers with its path. */
function imageBlockOf(entry: JsonRecord, save: (image: JsonRecord) => string): JsonRecord {
  const source = recordField(entry, "source");
  const mimeType = stringField(source, "media_type") ?? "image/png";
  const picture = stringField(source, "data");
  if (picture === undefined) {
    return unsentNoteOf(`an image (${stringField(source, "type") ?? mimeType})`);
  }
  return { type: "text", text: `\n[The user attached an image: ${save({ mimeType, data: picture })}]\n` };
}

function promptBlockOf(entry: JsonRecord, save: (image: JsonRecord) => string): JsonRecord | undefined {
  const kind = stringField(entry, "type");
  if (kind === "text") {
    return { type: "text", text: stringField(entry, "text") ?? "" };
  }
  if (kind === "image") {
    return imageBlockOf(entry, save);
  }
  if (kind === "document") {
    return documentBlockOf(entry);
  }
  return undefined;
}

/** Desktop's message content as text blocks for `agy`. */
function promptBlocksOf(
  content: JsonValue | undefined,
  saveImage: (image: JsonRecord) => string,
): JsonRecord[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  if (!Array.isArray(content)) {
    return [{ type: "text", text: "" }];
  }
  const blocks: JsonRecord[] = [];
  for (const entry of content.filter(isJsonRecord)) {
    const block = promptBlockOf(entry, saveImage);
    if (block !== undefined) {
      blocks.push(block);
    }
  }
  return blocks;
}

export { promptBlocksOf };
