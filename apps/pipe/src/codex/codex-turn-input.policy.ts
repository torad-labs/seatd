import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import { promptBlocksOf, type SaveAttached } from "../acp/acp-prompt-blocks.policy.ts";

/*
 * What a Desktop message says, as the input of a Codex turn (codex-cli 0.170.0's `UserInput`): an image Desktop sent
 * is given as one, and all else as `agy` is given it, a document by the path it is kept at. Codex takes an image only
 * as its data and leaves a linked one out, so that one is told as its link.
 */

function imageInputOf(entry: JsonRecord): JsonRecord | undefined {
  const source = recordField(entry, "source");
  const mediaType = stringField(source, "media_type");
  const base64 = stringField(source, "data");
  if (stringField(entry, "type") !== "image" || mediaType === undefined || base64 === undefined) {
    return undefined;
  }
  return { type: "image", url: `data:${mediaType};base64,${base64}` };
}

/** Desktop's message content as Codex's input; `save` keeps an attached file where Codex can read it. */
function userInputOf(content: JsonValue | undefined, save: SaveAttached): JsonRecord[] {
  if (!Array.isArray(content)) {
    return promptBlocksOf(content, save);
  }
  const input = content.filter(isJsonRecord).flatMap((entry): JsonRecord[] => {
    const image = imageInputOf(entry);
    if (image !== undefined) {
      return [image];
    }
    return promptBlocksOf([entry], save);
  });
  if (input.length === 0) {
    return [{ type: "text", text: "" }];
  }
  return input;
}

export { userInputOf };
