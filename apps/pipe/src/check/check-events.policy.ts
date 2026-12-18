import { isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { RecordRule } from "./check-data.types.ts";
import type { Observation, ObservationSource, SentMessage } from "./check-timeline.types.ts";

/*
 * The moments a check's questions are measured between, found in a run's timeline. Desktop's side is Claude's
 * stream-JSON (user lines, control requests and responses, assistant text and results); the agent's side is ACP
 * (`session/prompt` and its answer); what counts as the agent having read a message, or having started a command,
 * is the agent check's data (`RecordRule`).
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
  return firstAt(timeline, {
    source: "desktopIn",
    where: (record: JsonRecord): boolean => record.type === "user" && record.uuid === message.uuid,
  });
}

/** When the translator gave the agent a prompt holding the message. */
function givenAt(timeline: readonly Observation[], message: SentMessage): number | undefined {
  return firstAt(timeline, {
    source: "toAgent",
    where: (record: JsonRecord): boolean =>
      record.method === "session/prompt" && JSON.stringify(record).includes(message.marker),
  });
}

/** When the agent's transcript first recorded the message as read, by the check's rule. */
function readAt(
  timeline: readonly Observation[],
  input: { readonly message: SentMessage; readonly rule: RecordRule },
): number | undefined {
  return firstAt(timeline, {
    source: "transcript",
    where: (record: JsonRecord): boolean => isRuleRecord(record, input.rule, input.message.marker),
  });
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

/** When Desktop's control request was answered. */
function answeredAt(timeline: readonly Observation[], requestId: string): number | undefined {
  return firstAt(timeline, {
    source: "desktopOut",
    where: (record: JsonRecord): boolean =>
      record.type === "control_response" &&
      stringField(recordField(record, "response"), "request_id") === requestId,
  });
}

/** When the agent first said it started a command holding `text` (any command when undefined), from `after` on. */
function commandAt(
  timeline: readonly Observation[],
  input: { readonly rule: RecordRule; readonly after: number; readonly text?: string | undefined },
): number | undefined {
  return firstAt(timeline, {
    source: "fromAgent",
    after: input.after,
    where: (record: JsonRecord): boolean => isRuleRecord(record, input.rule, input.text),
  });
}

/** When Desktop was shown the message as taken in: its echo, the `isReplay` user line with the message's uuid. */
function echoAt(timeline: readonly Observation[], message: SentMessage): number | undefined {
  return firstAt(timeline, {
    source: "desktopOut",
    where: (record: JsonRecord): boolean =>
      record.type === "user" && record.isReplay === true && record.uuid === message.uuid,
  });
}

/** When the agent first streamed a thought (ACP `agent_thought_chunk`), from `after` on. */
function thoughtAt(timeline: readonly Observation[], after: number): number | undefined {
  return firstAt(timeline, {
    source: "fromAgent",
    after,
    where: (record: JsonRecord): boolean =>
      stringField(recordField(recordField(record, "params"), "update"), "sessionUpdate") ===
      "agent_thought_chunk",
  });
}

export type { Look };
export {
  answeredAt,
  commandAt,
  echoAt,
  firstSeen,
  givenAt,
  isRuleRecord,
  pathText,
  readAt,
  repliedAt,
  resultAt,
  sentAt,
  thoughtAt,
};
