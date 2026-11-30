import { desktopModelOf, MODEL_PREFIX } from "./acp-args.policy.ts";
import { parseJsonRecordLine, stringField } from "./acp-json.policy.ts";

/*
 * Pure metadata helpers for `agy-mirror.policy.ts`: workspace URI decoding, `USER_REQUEST` stripping,
 * model-name mapping, and transcript timestamp watermarks.
 */

const FILE_URI_PREFIX = "file://";
const USER_REQUEST_PATTERN = /<USER_REQUEST>\s*(?<body>[\s\S]*?)\s*<\/USER_REQUEST>/u;
const METADATA_SPLIT_PATTERN = /<ADDITIONAL_METADATA>/u;
const EFFORT_SUFFIX_PATTERN = /-(?:low|medium|high|xhigh)$/iu;

function parseIsoTimestampMs(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) {
    return parsed;
  }
  return undefined;
}

function decodeFileUriPath(entry: unknown): string | undefined {
  if (typeof entry !== "string" || !entry.startsWith(FILE_URI_PREFIX)) {
    return undefined;
  }
  try {
    const decoded = decodeURIComponent(entry.slice(FILE_URI_PREFIX.length));
    if (decoded.startsWith("/")) {
      return decoded;
    }
  } catch (error: unknown) {
    // Ignore malformed percent-encoding.
    if (!(error instanceof URIError)) {
      throw error;
    }
  }
  return undefined;
}

/** Extracts the first local filesystem path from `conversation_summaries.workspace_uris` JSON. */
function cwdFromWorkspaceUris(workspaceUrisJson: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(workspaceUrisJson);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  for (const entry of parsed) {
    const decoded = decodeFileUriPath(entry);
    if (decoded !== undefined) {
      return decoded;
    }
  }
  return undefined;
}

/** Strips `agy`'s `<USER_REQUEST>` / `<ADDITIONAL_METADATA>` wrappers from a `USER_INPUT` step. */
function stripAgyUserRequest(content: string): string {
  const matched = USER_REQUEST_PATTERN.exec(content);
  if (matched?.groups?.body !== undefined) {
    return matched.groups.body.trim();
  }
  const [beforeMeta] = content.split(METADATA_SPLIT_PATTERN);
  return (beforeMeta ?? content).trim();
}

/** Maps an `agy` step model id (e.g. `gemini-4-neon-xhigh`) to Desktop's model picker name. */
function desktopModelFromAgyStep(rawModel: string | undefined, prefix: string = MODEL_PREFIX): string {
  if (rawModel === undefined || rawModel.trim().length === 0) {
    return `${prefix}default`;
  }
  return desktopModelOf(rawModel.trim().replace(EFFORT_SUFFIX_PATTERN, ""), prefix);
}

/** Returns the epoch-ms timestamp of the latest timestamped record in a Claude JSONL transcript. */
function lastTimestampOfTranscript(jsonl: string | undefined): number | undefined {
  if (jsonl === undefined || jsonl.length === 0) {
    return undefined;
  }
  const lines = jsonl.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const parsed = parseIsoTimestampMs(stringField(parseJsonRecordLine(lines[index] ?? ""), "timestamp"));
    if (parsed !== undefined) {
      return parsed;
    }
  }
  return undefined;
}

export {
  cwdFromWorkspaceUris,
  desktopModelFromAgyStep,
  lastTimestampOfTranscript,
  parseIsoTimestampMs,
  stripAgyUserRequest,
};
