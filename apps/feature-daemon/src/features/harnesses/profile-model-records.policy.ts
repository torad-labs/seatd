import { isFields, readFields } from "@seatd/pipe-plan/profile-fields";
import type { FieldValue, SinceRule } from "#kernel/record-rules.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { ModelRecordRules, ToolRecordRules } from "./harness.types.ts";
import { readList, readRule } from "./pipe-inbox-records.policy.ts";
import { MODEL_RECORD_KEYS, SINCE_RULE_KEYS, TOOL_RECORD_KEYS } from "./profile-keys.policy.ts";

/**
 * `status.transcript.model`: what a seat's transcript says of its model's output, as profile data. `since` is an
 * ordered list of rules, the first a record matches deciding whether it moves the start of the model's silence, so a
 * record of the program's own, such as a retried request or the error that ends one, can be named as never moving it.
 * `tools` names the records that start and end the program's tool uses, in the record grammar `pipeInbox.records`
 * uses, so a silent turn waits on a tool at work rather than on the model. `tools.inMessage` names how a record says
 * which of the program's messages wrote it, so a bounded read can take in the newest message whole and see every tool
 * use it started, wherever the tail was cut.
 */

function readFieldValues(raw: unknown, at: string): Result<Readonly<Record<string, FieldValue>>, string> {
  if (!isFields(raw) || Object.keys(raw).length === 0) {
    return err(`${at} must be a nonempty object of literal string or boolean fields`);
  }
  const values: Record<string, FieldValue> = Object.create(null);
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string" && typeof value !== "boolean") {
      return err(`${at} values must be strings or booleans`);
    }
    values[key] = value;
  }
  return ok(values);
}

function readSinceRule(raw: unknown, at: string): Result<SinceRule, string> {
  const fields = readFields(raw, { at, keys: SINCE_RULE_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const { isProgress } = fields.value;
  if (typeof isProgress !== "boolean") {
    return err(`${at}.isProgress must be true or false`);
  }
  const match = readFieldValues(fields.value.match, `${at}.match`);
  if (!match.ok) {
    return match;
  }
  return ok({ isProgress, match: match.value });
}

function readToolRecords(raw: unknown): Result<ToolRecordRules, string> {
  const at = "status.transcript.model.tools";
  const fields = readFields(raw, { at, keys: TOOL_RECORD_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const started = readList(fields.value.started, { at: `${at}.started`, read: readRule });
  if (!started.ok) {
    return started;
  }
  const ended = readList(fields.value.ended, { at: `${at}.ended`, read: readRule });
  if (!ended.ok) {
    return ended;
  }
  if (fields.value.inMessage === undefined) {
    return ok({ started: started.value, ended: ended.value });
  }
  const inMessage = readList(fields.value.inMessage, { at: `${at}.inMessage`, read: readRule });
  if (!inMessage.ok) {
    return inMessage;
  }
  return ok({ started: started.value, ended: ended.value, inMessage: inMessage.value });
}

export function readModelRecords(raw: unknown): Result<ModelRecordRules, string> {
  const fields = readFields(raw, { at: "status.transcript.model", keys: MODEL_RECORD_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const since = readList(fields.value.since, { at: "status.transcript.model.since", read: readSinceRule });
  if (!since.ok) {
    return since;
  }
  const tools = readToolRecords(fields.value.tools);
  if (!tools.ok) {
    return tools;
  }
  return ok({ since: since.value, tools: tools.value });
}
