import { isFields, optional, readFields, readText } from "@seatd/pipe-plan/profile-fields";
import type { ActivityRecordRules } from "#kernel/activity-record.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { TerminalTurnRules, TurnEndRecord, TurnRecord } from "./harness.types.ts";
import {
  ACTIVITY_RECORD_KEYS,
  ACTIVITY_RULE_KEYS,
  TERMINAL_TURN_KEYS,
  TURN_END_KEYS,
} from "./profile-keys.policy.ts";

function readMatch(raw: unknown, at: string): Result<Readonly<Record<string, string>>, string> {
  if (!isFields(raw) || Object.keys(raw).length === 0) {
    return err(`${at} must be a nonempty object of literal string fields`);
  }
  const strings: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      return err(`${at} values must be strings`);
    }
    strings[key] = value;
  }
  return ok(strings);
}

/** Event field values are literal strings, not regexes against serialized user content. */
function readActivityRecords(raw: unknown): Result<ActivityRecordRules, string> {
  const fields = readFields(raw, { at: "status.transcript", keys: ACTIVITY_RECORD_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const timestamp = readText(fields.value.timestamp, "status.transcript.timestamp");
  if (!timestamp.ok) {
    return timestamp;
  }
  if (!Array.isArray(fields.value.rules)) {
    return err("status.transcript.rules must be a list");
  }
  const rules: ActivityRecordRules["rules"][number][] = [];
  for (const rawRule of fields.value.rules) {
    const rule = readFields(rawRule, { at: "status.transcript.rules[]", keys: ACTIVITY_RULE_KEYS });
    if (!rule.ok) {
      return rule;
    }
    const { state } = rule.value;
    if (state !== "working" && state !== "idle" && state !== "waiting") {
      return err("status.transcript.rules[].state must be working, idle or waiting");
    }
    const match = readMatch(rule.value.match, "status.transcript.rules[].match");
    if (!match.ok) {
      return match;
    }
    rules.push({ state, match: match.value });
  }
  return ok({ timestamp: timestamp.value, rules });
}

function readTurnRecords(raw: unknown, at: string): Result<readonly TurnRecord[], string> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return err(`${at} must be a nonempty list of records`);
  }
  const records: TurnRecord[] = [];
  for (const rawRule of raw) {
    const rule = readFields(rawRule, { at: `${at}[]`, keys: ["match"] });
    if (!rule.ok) {
      return rule;
    }
    const match = readMatch(rule.value.match, `${at}[].match`);
    if (!match.ok) {
      return match;
    }
    records.push({ match: match.value });
  }
  return ok(records);
}

function readTurnEnds(raw: unknown): Result<readonly TurnEndRecord[], string> {
  const at = "terminalTurn.ended";
  if (!Array.isArray(raw) || raw.length === 0) {
    return err(`${at} must be a nonempty list of records`);
  }
  const ends: TurnEndRecord[] = [];
  for (const rawRule of raw) {
    const rule = readFields(rawRule, { at: `${at}[]`, keys: TURN_END_KEYS });
    if (!rule.ok) {
      return rule;
    }
    const { interrupted = false } = rule.value;
    if (typeof interrupted !== "boolean") {
      return err(`${at}[].interrupted must be true or false`);
    }
    const match = readMatch(rule.value.match, `${at}[].match`);
    if (!match.ok) {
      return match;
    }
    ends.push({ match: match.value, isInterrupted: interrupted });
  }
  return ok(ends);
}

/** `terminalTurn`: at least one record must end a turn, or none of the program's ever would. */
function readTerminalTurn(raw: unknown): Result<TerminalTurnRules, string> {
  const fields = readFields(raw, { at: "terminalTurn", keys: TERMINAL_TURN_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const ended = readTurnEnds(fields.value.ended);
  if (!ended.ok) {
    return ended;
  }
  const opened = optional(fields.value.opened, (present) => readTurnRecords(present, "terminalTurn.opened"));
  if (!opened.ok) {
    return opened;
  }
  return ok({ ended: ended.value, opened: opened.value });
}

export { readActivityRecords, readTerminalTurn };
