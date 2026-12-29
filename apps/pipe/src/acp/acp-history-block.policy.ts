import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import type { AttachedFile } from "./agy-connection.types.ts";

type Save = (file: AttachedFile) => string;
/** Binary attachments retain their media type and metadata. Only the connection making the
 * handoff materializes files. Never dereference a URL or accept a caller-selected local path. */
function attached(block: JsonRecord, save: Save): JsonRecord {
  const source = recordField(block, "source");
  const base64 = stringField(source, "data");
  if (source?.type !== "base64" || base64 === undefined) {
    return block;
  }
  const mediaType = stringField(source, "media_type") ?? "application/octet-stream";
  try {
    return { ...block, source: { type: "file", mediaType, path: save({ mediaType, base64 }) } };
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return {
      ...block,
      source: {
        type: "unavailable",
        mediaType,
        reason: "Invalid attachment encoding in the original transcript",
      },
    };
  }
}

function historyBlock(block: JsonRecord, save: Save): JsonRecord {
  if (block.type === "image" || block.type === "document") {
    return attached(block, save);
  }
  if (block.type === "tool_result" && Array.isArray(block.content)) {
    return {
      ...block,
      content: block.content.map((part: JsonValue): JsonValue => {
        if (isJsonRecord(part)) {
          return historyBlock(part, save);
        }
        return part;
      }),
    };
  }
  return block;
}

export type { Save };
export { historyBlock };
