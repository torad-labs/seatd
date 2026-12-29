import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import type { AttachedFile } from "./agy-connection.types.ts";

/*
 * What a Desktop message says, as the text `agy` is given: its text, a plain-text document's text, any other attached
 * file as the path it is kept at, a linked one as its link, and an attachment that is none of these as a note that
 * says so. Codex is given the same, but for the images it takes as they are (`codex/codex-turn-input.policy.ts`).
 */

/** Keeps a file where the agent can read it, and answers with its path; undefined when it could not be kept. */
type SaveAttached = (file: AttachedFile) => string | undefined;

const UNNAMED_FILE = "application/octet-stream";
const UNNAMED_IMAGE = "image/png";

/** Where the attachment is: the path its bytes are kept at, or the link it was given as; none when it has neither. */
function placeOf(source: JsonRecord | undefined, mediaType: string, save: SaveAttached): string | undefined {
  const kind = stringField(source, "type");
  const base64 = stringField(source, "data");
  if (kind === "base64" && base64 !== undefined) {
    return save({ mediaType, base64 });
  }
  if (kind === "url") {
    return stringField(source, "url");
  }
  return undefined;
}

/** An attachment as the agent is told of it, so neither it nor the person is left guessing. */
function attachedNoteOf(what: string, place: string | undefined): JsonRecord {
  let said = `The user attached ${what}: ${place}`;
  if (place === undefined) {
    said = `The user attached ${what} in Claude Desktop; this agent could not be given it. Ask for it as text if you need it.`;
  }
  return { type: "text", text: `\n[${said}]\n` };
}

function titleOf(entry: JsonRecord): string {
  const title = stringField(entry, "title");
  if (title === undefined || title.length === 0) {
    return "";
  }
  return ` "${title}"`;
}

/** A Desktop `document` block: a plain-text document's text itself, any other kind as where it is. */
function documentBlockOf(entry: JsonRecord, save: SaveAttached): JsonRecord {
  const source = recordField(entry, "source");
  const text = stringField(source, "data");
  if (stringField(source, "type") === "text" && text !== undefined) {
    return { type: "text", text: `\n[Attached document${titleOf(entry)}]\n${text}\n` };
  }
  const mediaType = stringField(source, "media_type");
  const what = `a document${titleOf(entry)} (${mediaType ?? "a file"})`;
  return attachedNoteOf(what, placeOf(source, mediaType ?? UNNAMED_FILE, save));
}

function imageBlockOf(entry: JsonRecord, save: SaveAttached): JsonRecord {
  const source = recordField(entry, "source");
  return attachedNoteOf(
    "an image",
    placeOf(source, stringField(source, "media_type") ?? UNNAMED_IMAGE, save),
  );
}

function promptBlockOf(entry: JsonRecord, save: SaveAttached): JsonRecord | undefined {
  const kind = stringField(entry, "type");
  if (kind === "text") {
    return { type: "text", text: stringField(entry, "text") ?? "" };
  }
  if (kind === "image") {
    return imageBlockOf(entry, save);
  }
  if (kind === "document") {
    return documentBlockOf(entry, save);
  }
  return undefined;
}

/** Keeps a message's files with `save`. One that cannot be kept is told to the person; the rest of the message goes. */
function savingOrWarning(
  save: (file: AttachedFile) => string,
  warn: (warning: string) => void,
): SaveAttached {
  let number = 0;
  return (file: AttachedFile): string | undefined => {
    number += 1;
    try {
      return save(file);
    } catch (error: unknown) {
      // Neither the file contents nor the private destination path belong in a Desktop warning.
      let why = "could not be saved";
      if (error instanceof SyntaxError) {
        why = "could not be decoded";
      }
      warn(
        `Attachment ${number} ${why}. The other content will go through. Reattach this file or paste its text.`,
      );
      return undefined;
    }
  };
}

/** Desktop's message content as text blocks for the agent. */
function promptBlocksOf(content: JsonValue | undefined, save: SaveAttached): JsonRecord[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  if (!Array.isArray(content)) {
    return [{ type: "text", text: "" }];
  }
  const blocks: JsonRecord[] = [];
  for (const entry of content.filter(isJsonRecord)) {
    const block = promptBlockOf(entry, save);
    if (block !== undefined) {
      blocks.push(block);
    }
  }
  return blocks;
}

export type { SaveAttached };
export { promptBlocksOf, savingOrWarning };
