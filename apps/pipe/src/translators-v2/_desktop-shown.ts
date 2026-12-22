import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { arrayField, isJsonRecord, recordField } from "../acp/acp-json.policy.ts";

/* What Desktop was shown, frame by frame: how a reader would say each, and every field it came with. */

const NOT_READ = "notice agy's transcript has not been read in this session";

function word(value: JsonValue | undefined): string {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value ?? null);
}

/** One block of a message as a reader would say it. */
function blockLine(block: JsonRecord): string {
  switch (block.type) {
    case "text":
      return `text "${word(block.text)}"`;
    case "thinking":
      return `thinking "${word(block.thinking)}"`;
    case "tool_use":
      return `call ${word(block.id)} ${word(block.name)}`;
    case "tool_result":
      return `result of ${word(block.tool_use_id)} "${word(block.content)}"`;
    default:
      return word(block.type);
  }
}

function systemLine(line: JsonRecord): string {
  if (line.subtype === "session_state_changed") {
    return `state ${word(line.state)}`;
  }
  if (line.subtype === "informational") {
    return `notice ${word(line.content).split(",")[0]}`;
  }
  return word(line.subtype);
}

/** One thing Desktop was shown: how a reader would say it, and every field it came with. */
interface Shown {
  readonly line: string;
  readonly fields: JsonRecord;
}

function lineOf(frame: JsonRecord): string {
  switch (frame.type) {
    case "system":
      return systemLine(frame);
    case "user":
      return `echo ${word(frame.uuid)}`;
    case "control_request": {
      const request = recordField(frame, "request");
      return `card ${word(request?.tool_name)} ${word(request?.input)}`;
    }
    case "control_response": {
      const response = recordField(frame, "response");
      return `${word(response?.subtype)} for ${word(response?.request_id)}`;
    }
    case "command_lifecycle":
      return `${word(frame.state)} ${word(frame.command_uuid)}`;
    case "result":
      return `ended ${word(frame.user_message_uuid)} ${word(frame.subtype)}`;
    default:
      return word(frame.type);
  }
}

/** Ids and times no two sessions share. Every other field is compared. */
const UNSHARED: ReadonlySet<string> = new Set([
  "uuid",
  "session_id",
  "duration_ms",
  "duration_api_ms",
  "message.id",
  "event.message.id",
]);

/** Where two values differ, by path: `-` only the bridge has it, `+` only the translator, `~` they differ. */
function fieldGaps(bridge: JsonRecord, translator: JsonRecord, under = ""): readonly string[] {
  const keys = new Set([...Object.keys(bridge), ...Object.keys(translator)]);
  return [...keys].flatMap((key) => {
    const path = `${under}${key}`;
    const [ours, theirs] = [bridge[key], translator[key]];
    if (UNSHARED.has(path) || JSON.stringify(ours) === JSON.stringify(theirs)) {
      return [];
    }
    if (theirs === undefined) {
      return [`-${path}`];
    }
    if (ours === undefined) {
      return [`+${path}`];
    }
    if (isJsonRecord(ours) && isJsonRecord(theirs)) {
      return fieldGaps(ours, theirs, `${path}.`);
    }
    return [`~${path}`];
  });
}

/** The text one event adds to a block, by the field that holds it. */
const TEXT_FIELDS = ["text", "thinking"] as const;

/** One event of a live message, whole but for the text it adds, which `agy` may send in any number of pieces. */
function eventIn(frame: JsonRecord): { readonly shown: Shown; readonly text: string | undefined } {
  const event = recordField(frame, "event") ?? {};
  const delta = recordField(event, "delta");
  const field = TEXT_FIELDS.find((name) => typeof delta?.[name] === "string");
  const at = ["live", event.type, event.index].filter((part) => part !== undefined).join(" ");
  if (delta === undefined || field === undefined) {
    return { shown: { line: at, fields: frame }, text: undefined };
  }
  const { [field]: text, ...rest } = delta;
  const fields = { ...frame, event: { ...event, delta: rest } };
  return { shown: { line: `${at} ${field}`, fields }, text: word(text) };
}

function shownIn(frame: JsonRecord): readonly Shown[] {
  if (frame.type === "control_request") {
    // The card's id is the route's own.
    return [{ line: lineOf(frame), fields: recordField(frame, "request") ?? {} }];
  }
  if (frame.type !== "assistant" && (frame.type !== "user" || frame.isReplay === true)) {
    return [{ line: lineOf(frame), fields: frame }];
  }
  // One frame may hold several blocks or one each, which Desktop reads alike.
  const { content: _, ...message } = recordField(frame, "message") ?? {};
  return arrayField(recordField(frame, "message"), "content")
    .filter(isJsonRecord)
    .map((block) => ({ line: blockLine(block), fields: { ...frame, message, block } }));
}

/** Whether two pieces of text belong to one another: nothing but their text, and what no two share, differs. */
function isSamePiece(one: Shown, other: Shown): boolean {
  return one.line === other.line && fieldGaps(one.fields, other.fields).length === 0;
}

/** Everything Desktop was shown, in order. */
function shownFrom(frames: readonly JsonRecord[]): readonly Shown[] {
  const shown: Shown[] = [];
  let piece: { readonly at: Shown; text: string } | undefined;
  const endPiece = (): void => {
    if (piece !== undefined) {
      shown.push({ line: `${piece.at.line} "${piece.text}"`, fields: piece.at.fields });
      piece = undefined;
    }
  };
  for (const frame of frames) {
    const { shown: event, text } = eventIn(frame);
    const isPiece = frame.type === "stream_event" && text !== undefined;
    if (isPiece && piece !== undefined && isSamePiece(piece.at, event)) {
      piece.text += text;
    } else {
      endPiece();
      if (frame.type !== "stream_event") {
        shown.push(...shownIn(frame));
      } else if (text === undefined) {
        shown.push(event);
      } else {
        piece = { at: event, text };
      }
    }
  }
  endPiece();
  return shown.filter(({ line }) => line !== NOT_READ);
}

export type { Shown };
export { fieldGaps, shownFrom };
