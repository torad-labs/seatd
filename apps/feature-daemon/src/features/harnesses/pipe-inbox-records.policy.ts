import { type Fields, isFields, readFields } from "@seatd/pipe-plan/profile-fields";
import { err, ok, type Result } from "#kernel/result.ts";
import type {
  PipeInboxRecords,
  PipeRecordFact,
  PipeRecordMatch,
  PipeRecordRule,
} from "./pipe-inbox.types.ts";
import { PIPE_RECORD_RULE_KEYS, PIPE_RECORDS_KEYS } from "./profile-keys.policy.ts";

/*
 * `pipeInbox.records` (34-seat-inbox.md section 14): the records of the program's transcript that say what became of
 * a message, and which tool uses its running turn still runs, as profile data. A rule matches a record whose fields
 * equal its `match`, and reads the uuid or the words at its `field`; a dotted name reaches into an object. A rule with
 * `each` reads the record's list at that name, item by item, an item counting when its fields equal the rule's
 * `where`, and reads `field` on the item. A `dequeued` rule reads nothing: the record names no message.
 */

/** The kinds of record a profile may leave out: without them a cancel waits its ceiling, and no tool is detached. */
const OPTIONAL_FACTS = ["toolStarted", "toolEnded", "withdrawn", "uncertain"] as const;
const OPTIONAL_MATCHES = ["dequeued", "provisional"] as const;
const REQUIRED_RECORDS = ["started", "absorbed", "dropped", "queued"] as const;
const PATH_SEPARATOR = ".";

function readMatch(raw: unknown, at: string): Result<Readonly<Record<string, string>>, string> {
  if (!isFields(raw) || Object.values(raw).some((value) => typeof value !== "string")) {
    return err(`${at} must be an object of strings`);
  }
  const match: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    match[key] = String(value);
  }
  return ok(match);
}

function readMatchRule(raw: unknown, at: string): Result<PipeRecordMatch, string> {
  const fields = readFields(raw, { at, keys: PIPE_RECORD_RULE_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const match = readMatch(fields.value.match, `${at}.match`);
  if (!match.ok) {
    return match;
  }
  return ok({ match: match.value });
}

/** A rule's `each` and `where`: both or neither. */
function readEach(fields: Fields, at: string): Result<Pick<PipeRecordRule, "each" | "where">, string> {
  const { each, where } = fields;
  if (each === undefined && where === undefined) {
    return ok({});
  }
  if (typeof each !== "string" || each === "") {
    return err(`${at}.each must name a list, with where`);
  }
  const itemMatch = readMatch(where, `${at}.where`);
  if (!itemMatch.ok) {
    return itemMatch;
  }
  return ok({ each, where: itemMatch.value });
}

function readRule(raw: unknown, at: string): Result<PipeRecordRule, string> {
  const matched = readMatchRule(raw, at);
  if (!matched.ok) {
    return matched;
  }
  if (!isFields(raw)) {
    return err(`${at} must be an object`);
  }
  const each = readEach(raw, at);
  if (!each.ok) {
    return each;
  }
  const { field } = raw;
  if (typeof field !== "string" || field === "") {
    return err(`${at}.field must name a field`);
  }
  return ok({ ...matched.value, ...each.value, field });
}

function readList<Rule>(
  raw: unknown,
  options: { readonly at: string; read(entry: unknown, at: string): Result<Rule, string> },
): Result<readonly Rule[], string> {
  if (!Array.isArray(raw)) {
    return err(`${options.at} must be a list of rules`);
  }
  const rules: Rule[] = [];
  for (const [index, entry] of raw.entries()) {
    const rule = options.read(entry, `${options.at}[${index}]`);
    if (!rule.ok) {
      return rule;
    }
    rules.push(rule.value);
  }
  return ok(rules);
}

function readRules<Rule>(
  fields: Fields,
  options: {
    readonly keys: readonly string[];
    readonly isOptional?: true;
    read(entry: unknown, at: string): Result<Rule, string>;
  },
): Result<Record<string, readonly Rule[]>, string> {
  const result: Record<string, readonly Rule[]> = {};
  for (const key of options.keys) {
    if (!options.isOptional || fields[key] !== undefined) {
      const read = readList(fields[key], { at: `pipeInbox.records.${key}`, read: options.read });
      if (!read.ok) {
        return read;
      }
      result[key] = read.value;
    }
  }
  return ok(result);
}

function readRecords(raw: unknown): Result<PipeInboxRecords, string> {
  const fields = readFields(raw, { at: "pipeInbox.records", keys: PIPE_RECORDS_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const required = readRules(fields.value, { keys: REQUIRED_RECORDS, read: readRule });
  if (!required.ok) {
    return required;
  }
  const facts = readRules(fields.value, { keys: OPTIONAL_FACTS, read: readRule, isOptional: true });
  const matches = readRules(fields.value, { keys: OPTIONAL_MATCHES, read: readMatchRule, isOptional: true });
  if (!facts.ok) {
    return facts;
  }
  if (!matches.ok) {
    return matches;
  }
  const { queuedUuidField } = fields.value;
  if (
    queuedUuidField !== undefined &&
    (typeof queuedUuidField !== "string" || queuedUuidField.length === 0)
  ) {
    return err("pipeInbox.records.queuedUuidField must name a field");
  }
  const { started = [], absorbed = [], dropped = [], queued = [] } = required.value;
  return ok({
    ...facts.value,
    ...matches.value,
    started,
    absorbed,
    dropped,
    queued,
    toolStarted: facts.value.toolStarted ?? [],
    toolEnded: facts.value.toolEnded ?? [],
    dequeued: matches.value.dequeued ?? [],
    ...(queuedUuidField !== undefined && { queuedUuidField }),
  });
}

/** The value at a field name, a dotted name reaching into objects. */
function valueAt(record: unknown, field: string): unknown {
  let value: unknown = record;
  for (const part of field.split(PATH_SEPARATOR)) {
    if (!isFields(value)) {
      return undefined;
    }
    value = value[part];
  }
  return value;
}

function isMatch(record: unknown, match: Readonly<Record<string, string>>): boolean {
  return Object.entries(match).every(([field, wanted]) => valueAt(record, field) === wanted);
}

/** The strings one rule reads from a record: on the record itself, or on each item of its list that matches. */
function ruleValues(record: unknown, rule: PipeRecordRule): string[] {
  if (!isMatch(record, rule.match)) {
    return [];
  }
  const { each, where = {} } = rule;
  let sources: readonly unknown[] = [record];
  if (each !== undefined) {
    const list = valueAt(record, each);
    sources = [];
    if (Array.isArray(list)) {
      sources = list.filter((member: unknown) => isMatch(member, where));
    }
  }
  return sources.map((source) => valueAt(source, rule.field)).filter((value) => typeof value === "string");
}

/** The string the first rule that matches the record reads at its field, if any. */
function matchedValue(record: unknown, rules: readonly PipeRecordRule[]): string | undefined {
  for (const rule of rules) {
    const [value] = ruleValues(record, rule);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

/** What one transcript record says of a message under the profile's rules, or undefined when nothing. */
function pipeRecordFact(record: unknown, records: PipeInboxRecords): PipeRecordFact | undefined {
  if (records.provisional?.some((rule) => isMatch(record, rule.match)) === true) {
    return undefined;
  }
  for (const kind of ["started", "absorbed", "dropped", "uncertain"] as const) {
    const uuid = matchedValue(record, records[kind] ?? []);
    if (uuid !== undefined) {
      const isWithdrawal = kind === "dropped" && matchedValue(record, records.withdrawn ?? []) === uuid;
      return { kind, uuid, ...(isWithdrawal && { isWithdrawal: true }) };
    }
  }
  const text = matchedValue(record, records.queued);
  if (text !== undefined) {
    const uuid = valueAt(record, records.queuedUuidField ?? "");
    return { kind: "queued", text, ...(typeof uuid === "string" && uuid !== "" && { uuid }) };
  }
  return undefined;
}

/**
 * Whether the record says a message entered the program's queue while naming neither its words nor its uuid, under
 * the profile's `queued` rules: the enqueue Claude Code 2.1.330 writes for a prompt it holds while a turn runs.
 */
function isUnnamedQueueRecord(record: unknown, records: PipeInboxRecords): boolean {
  if (!records.queued.some((rule) => isMatch(record, rule.match))) {
    return false;
  }
  const uuid = valueAt(record, records.queuedUuidField ?? "");
  return matchedValue(record, records.queued) === undefined && (typeof uuid !== "string" || uuid === "");
}

/** Whether the record says a message left the program's queue, under the profile's `dequeued` rules. */
function isDequeueRecord(record: unknown, records: PipeInboxRecords): boolean {
  return records.dequeued.some((rule) => isMatch(record, rule.match));
}

/**
 * The tool uses the records show started and never ended, in the order they started: what the running turn still
 * runs, as far as the records reach.
 */
function runningToolUses(records: readonly unknown[], rules: PipeInboxRecords): string[] {
  const started: string[] = [];
  const ended = new Set<string>();
  for (const record of records) {
    for (const rule of rules.toolStarted) {
      started.push(...ruleValues(record, rule));
    }
    for (const rule of rules.toolEnded) {
      for (const toolUse of ruleValues(record, rule)) {
        ended.add(toolUse);
      }
    }
  }
  return [...new Set(started)].filter((toolUse) => !ended.has(toolUse));
}

/**
 * Strings that pick the lines a read parses for the rules: an item's values where the rule reads items, else the
 * record's. A line holding one is parsed, and the rule decides.
 */
function ruleNeedles(rules: readonly (PipeRecordMatch | PipeRecordRule)[]): string[] {
  const needles = rules.flatMap((rule) => {
    if ("where" in rule && rule.where !== undefined) {
      return Object.values(rule.where);
    }
    return Object.values(rule.match);
  });
  return [...new Set(needles)];
}

export { isDequeueRecord, isUnnamedQueueRecord, pipeRecordFact, readRecords, ruleNeedles, runningToolUses };
