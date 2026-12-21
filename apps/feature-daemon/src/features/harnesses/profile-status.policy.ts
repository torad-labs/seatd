import { isFields, optional, readFields } from "@seatd/pipe-plan/profile-fields";
import { err, ok, type Result } from "#kernel/result.ts";
import { readPattern } from "./configured-profile-sections.policy.ts";
import type { HarnessProfile, TranscriptStatusRules } from "./harness.types.ts";
import { readActivityRecords } from "./profile-activity-records.policy.ts";
import { STATUS_KEYS } from "./profile-keys.policy.ts";
import { readModelRecords } from "./profile-model-records.policy.ts";

const DEFAULT_IDLE_AFTER_MS = 2000;

function patternsOf(raw: unknown, at: string): Result<readonly RegExp[], string> {
  if (raw === undefined || raw === null) {
    return ok([]);
  }
  if (!Array.isArray(raw)) {
    return err(`${at} must be a list of regex sources or patterns`);
  }
  const patterns: RegExp[] = [];
  for (const [index, pattern] of raw.entries()) {
    let definition = pattern;
    if (typeof pattern === "string") {
      definition = { source: pattern, flags: "iu" };
    }
    const compiled = readPattern(definition, `${at}[${index}]`);
    if (!compiled.ok) {
      return compiled;
    }
    patterns.push(compiled.value);
  }
  return ok(patterns);
}

/** `status.transcript`: its lifecycle records, and what it says of the model's output when the profile names that. */
function readTranscriptStatus(raw: unknown): Result<TranscriptStatusRules, string> {
  const activity = readActivityRecords(raw);
  if (!activity.ok) {
    return activity;
  }
  let model: unknown;
  if (isFields(raw)) {
    ({ model } = raw);
  }
  const rules = optional(model, readModelRecords);
  if (!rules.ok) {
    return rules;
  }
  if (rules.value === undefined) {
    return activity;
  }
  return ok({ ...activity.value, model: rules.value });
}

export function readStatus(raw: unknown): Result<NonNullable<HarnessProfile["status"]>, string> {
  const fields = readFields(raw, {
    at: "status",
    keys: STATUS_KEYS,
  });
  if (!fields.ok) {
    return fields;
  }
  const status = fields.value;
  const working = patternsOf(status.working, "status.working");
  if (!working.ok) {
    return working;
  }
  const waiting = patternsOf(status.waiting, "status.waiting");
  if (!waiting.ok) {
    return waiting;
  }
  const idle = patternsOf(status.idle, "status.idle");
  if (!idle.ok) {
    return idle;
  }
  const idleAfterMs = status.idleAfterMs ?? DEFAULT_IDLE_AFTER_MS;
  if (typeof idleAfterMs !== "number" || !Number.isSafeInteger(idleAfterMs) || idleAfterMs < 0) {
    return err("status.idleAfterMs must be a non-negative safe integer");
  }
  const transcript = optional(status.transcript, readTranscriptStatus);
  if (!transcript.ok) {
    return transcript;
  }
  const record = optional(status.record, readActivityRecords);
  if (!record.ok) {
    return record;
  }
  return ok({
    record: record.value,
    working: working.value,
    waiting: waiting.value,
    idle: idle.value,
    idleAfterMs,
    transcript: transcript.value,
  });
}
