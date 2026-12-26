import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { RecordRule } from "./check-data.types.ts";
import type { Observation, ObservationSource, SentMessage, SentRequest } from "./check-timeline.types.ts";

/*
 * The moments a check's questions are measured between, found in a run's timeline. Desktop's side is Claude's
 * stream-JSON (user lines, control requests and responses, assistant text and results); when the translator gave the
 * agent a message is the driver witness's, since a message sent mid-turn reaches the agent through its hooks and never
 * crosses its input; what counts as the agent having read a message is the agent check's data (`RecordRule`).
 */

/** The value at a dotted path of a record, when it is a string or a number, as text. */
function pathText(record: JsonRecord, path: string): string | undefined {
  let at: unknown = record;
  for (const key of path.split(".")) {
    if (!isJsonRecord(at)) {
      return undefined;
    }
    at = at[key];
  }
  if (typeof at === "string") {
    return at;
  }
  if (typeof at === "number") {
    return String(at);
  }
  return undefined;
}

/** Whether a record is one the rule names and, when `text` is given, holds that text where the rule says. */
function isRuleRecord(record: JsonRecord, rule: RecordRule, text?: string): boolean {
  if (!Object.entries(rule.match).every(([path, value]) => pathText(record, path) === value)) {
    return false;
  }
  if (text === undefined) {
    return true;
  }
  let said = JSON.stringify(record);
  if (rule.textField !== undefined) {
    said = pathText(record, rule.textField) ?? "";
  }
  return said.includes(text);
}

interface Look {
  readonly source: ObservationSource;
  readonly after?: number | undefined;
  readonly until?: number | undefined;
  where(record: JsonRecord): boolean;
}

/** The first observation from `source` in the window that `where` accepts. */
function firstSeen(timeline: readonly Observation[], look: Look): Observation | undefined {
  const after = look.after ?? Number.NEGATIVE_INFINITY;
  const until = look.until ?? Number.POSITIVE_INFINITY;
  return timeline.find(
    (seen) => seen.source === look.source && seen.at >= after && seen.at <= until && look.where(seen.record),
  );
}

function firstAt(timeline: readonly Observation[], look: Look): number | undefined {
  return firstSeen(timeline, look)?.at;
}

/** When the check, as Desktop, wrote the message. */
function sentAt(timeline: readonly Observation[], message: SentMessage): number | undefined {
  return messageSent(timeline, message)?.at;
}

/** When the translator gave the agent the message. */
function givenAt(timeline: readonly Observation[], message: SentMessage): number | undefined {
  return firstAt(timeline, {
    source: "driver",
    where: (record: JsonRecord): boolean =>
      record.kind === "input" && record.status === "dispatched" && record.input === message.uuid,
  });
}

/** The agent's transcript first recording the message as read, by the check's rule. */
function readSeen(
  timeline: readonly Observation[],
  input: { readonly message: SentMessage; readonly rule: RecordRule },
): Observation | undefined {
  return firstSeen(timeline, {
    source: "transcript",
    where: (record: JsonRecord): boolean => isRuleRecord(record, input.rule, input.message.marker),
  });
}

/** When the agent's transcript first recorded the message as read. */
function readAt(
  timeline: readonly Observation[],
  input: { readonly message: SentMessage; readonly rule: RecordRule },
): number | undefined {
  return readSeen(timeline, input)?.at;
}

/** When Desktop was first shown assistant text holding `word`, from `after` on. */
function repliedAt(
  timeline: readonly Observation[],
  input: { word: string; after: number },
): number | undefined {
  return firstAt(timeline, {
    source: "desktopOut",
    after: input.after,
    where: (record: JsonRecord): boolean =>
      record.type === "assistant" &&
      JSON.stringify(recordField(record, "message") ?? {}).includes(input.word),
  });
}

/** When Desktop was next given a turn's result, from `after` on. */
function resultAt(timeline: readonly Observation[], after: number): number | undefined {
  return firstAt(timeline, {
    source: "desktopOut",
    after,
    where: (record: JsonRecord): boolean => record.type === "result",
  });
}

/**
 * What was seen after `seen`, by its place: Desktop sends in the very millisecond it was given a result, so a time does
 * not tell which of the two came first.
 */
function seenAfter(timeline: readonly Observation[], seen: Observation): readonly Observation[] {
  return timeline.slice(timeline.indexOf(seen) + 1);
}

/** The check, as Desktop, writing the message. */
function messageSent(timeline: readonly Observation[], message: SentMessage): Observation | undefined {
  return firstSeen(timeline, {
    source: "desktopIn",
    where: (record: JsonRecord): boolean => record.type === "user" && record.uuid === message.uuid,
  });
}

/** The check, as Desktop, writing the control request. */
function requestSent(
  timeline: readonly Observation[],
  request: SentRequest | undefined,
): Observation | undefined {
  if (request === undefined) {
    return undefined;
  }
  return firstSeen(timeline, {
    source: "desktopIn",
    where: (record: JsonRecord): boolean => record.request_id === request.requestId,
  });
}

/** Desktop's results that name one of the messages. */
function resultsNaming(
  timeline: readonly Observation[],
  messages: readonly SentMessage[],
): readonly Observation[] {
  return timeline.filter(
    (seen) =>
      seen.source === "desktopOut" &&
      seen.record.type === "result" &&
      messages.some((message) => message.uuid === seen.record.user_message_uuid),
  );
}

/** Desktop's results in the window that are errors. */
function errorResults(
  timeline: readonly Observation[],
  window: { readonly after: number | undefined; readonly until: number },
): readonly Observation[] {
  const after = window.after ?? Number.NEGATIVE_INFINITY;
  return timeline.filter(
    ({ at, source, record }) =>
      source === "desktopOut" &&
      record.type === "result" &&
      record.is_error === true &&
      at >= after &&
      at <= window.until,
  );
}

/** What a result says, as Desktop is told it: its own text, or its list of errors where it has none. */
function resultWords(record: JsonRecord): string {
  const said = stringField(record, "result") ?? "";
  if (said !== "") {
    return said;
  }
  return arrayField(record, "errors").map(String).join("; ");
}

/** Each time Desktop was shown the message as taken in: its echo, the `isReplay` user line with its uuid. */
function echoesOf(timeline: readonly Observation[], message: SentMessage): readonly Observation[] {
  return timeline.filter(
    ({ source, record }) =>
      source === "desktopOut" &&
      record.type === "user" &&
      record.isReplay === true &&
      record.uuid === message.uuid,
  );
}

/** The answer to Desktop's control request. */
function answerSeen(timeline: readonly Observation[], requestId: string): Observation | undefined {
  return firstSeen(timeline, {
    source: "desktopOut",
    where: (record: JsonRecord): boolean =>
      record.type === "control_response" &&
      stringField(recordField(record, "response"), "request_id") === requestId,
  });
}

/** When Desktop's control request was answered. */
function answeredAt(timeline: readonly Observation[], requestId: string): number | undefined {
  return answerSeen(timeline, requestId)?.at;
}

/** When Desktop was first shown the message as taken in. */
function echoAt(timeline: readonly Observation[], message: SentMessage): number | undefined {
  return echoesOf(timeline, message)[0]?.at;
}

export type { Look };
export {
  answeredAt,
  answerSeen,
  echoAt,
  echoesOf,
  errorResults,
  firstSeen,
  givenAt,
  isRuleRecord,
  messageSent,
  pathText,
  readAt,
  readSeen,
  repliedAt,
  requestSent,
  resultAt,
  resultsNaming,
  resultWords,
  seenAfter,
  sentAt,
};
