import { isJsonRecord } from "./json-shape.ts";

/*
 * How a profile's record rules read a program's own JSON records (34-seat-inbox.md section 14), as plain data: a rule
 * matches a record whose fields equal its `match`, a dotted name reaching into an object, and reads the string at its
 * `field`. A rule with `each` reads the record's list at that name, item by item, an item counting when its fields
 * equal the rule's `where`, and reads `field` on the item. The inbox reads a message's fate with them, and status
 * reads which tool uses a turn still runs and which records move the start of a model's silence.
 */

const PATH_SEPARATOR = ".";
const LIST_PLACE = /^\d+$/u;

/** One record rule, as the profile writes it. */
interface RecordRule {
  readonly match: Readonly<Record<string, string>>;
  readonly each?: string | undefined;
  readonly where?: Readonly<Record<string, string>> | undefined;
  readonly field: string;
}

/** A field's wanted value: a literal string, or a literal boolean for a program's flags. */
type FieldValue = string | boolean;

/**
 * One rule of an ordered list: the first rule whose `match` a record meets decides whether the record is the turn's
 * progress (the model's output, the turn's opening, a tool's end), which moves the start of a model's silence. A record
 * no rule matches is not.
 */
interface SinceRule {
  readonly isProgress: boolean;
  readonly match: Readonly<Record<string, FieldValue>>;
}

/** The rules that name a tool use's start and its end. */
interface ToolUseRules {
  readonly toolStarted: readonly RecordRule[];
  readonly toolEnded: readonly RecordRule[];
  /** How a record names the message that wrote it; absent for a program whose records do not say. */
  readonly inMessage?: readonly RecordRule[] | undefined;
}

/** The value at a field name, a dotted name reaching into objects, and by its number into a list. */
function valueAt(record: unknown, field: string): unknown {
  let value: unknown = record;
  for (const part of field.split(PATH_SEPARATOR)) {
    if (Array.isArray(value) && LIST_PLACE.test(part)) {
      value = value[Number(part)];
    } else if (isJsonRecord(value)) {
      value = value[part];
    } else {
      return undefined;
    }
  }
  return value;
}

function isRecordMatch(record: unknown, match: Readonly<Record<string, FieldValue>>): boolean {
  return Object.entries(match).every(([field, wanted]) => valueAt(record, field) === wanted);
}

/** The strings one rule reads from a record: on the record itself, or on each item of its list that matches. */
function ruleValues(record: unknown, rule: RecordRule): string[] {
  if (!isRecordMatch(record, rule.match)) {
    return [];
  }
  const { each, where = {} } = rule;
  let sources: readonly unknown[] = [record];
  if (each !== undefined) {
    const list = valueAt(record, each);
    sources = [];
    if (Array.isArray(list)) {
      sources = list.filter((member: unknown) => isRecordMatch(member, where));
    }
  }
  return sources.map((source) => valueAt(source, rule.field)).filter((value) => typeof value === "string");
}

/** The tool uses the records start and do not end, in the order they started. */
function runningToolUses(records: readonly unknown[], rules: ToolUseRules): string[] {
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

/** The tool uses one record starts, or ends, by the rules given for that. */
function toolUsesIn(record: unknown, rules: readonly RecordRule[]): string[] {
  return rules.flatMap((rule) => ruleValues(record, rule));
}

/** The message a record names as its own, or undefined for one that names none. */
function messageOf(record: unknown, rules: ToolUseRules): string | undefined {
  return toolUsesIn(record, rules.inMessage ?? [])[0];
}

/**
 * Whether records cut from the end of a longer list hold every tool use the newest message started. A model waits on
 * the tool uses of the message it is writing, and starts a new message only once it has stopped waiting, so a tool use
 * of an older message is one the program itself no longer waits on. They hold it whole when a record of another
 * message comes before the newest message's first record: the cut then fell outside the newest message. Records that
 * name no message, as a program's own notes do, decide nothing either way.
 */
function holdsNewestMessage(records: readonly unknown[], rules: ToolUseRules): boolean {
  if (rules.inMessage === undefined) {
    return false;
  }
  const messages = records.map((record) => messageOf(record, rules));
  const newest = messages.findLast((message) => message !== undefined);
  if (newest === undefined) {
    return false;
  }
  const begins = messages.indexOf(newest);
  return messages.slice(0, begins).some((message) => message !== undefined && message !== newest);
}

/** Whether a record moves the start of a model's silence: the first rule it matches says, and none means no. */
function movesSince(record: unknown, rules: readonly SinceRule[]): boolean {
  return rules.find((rule) => isRecordMatch(record, rule.match))?.isProgress === true;
}

export type { FieldValue, RecordRule, SinceRule, ToolUseRules };
export { holdsNewestMessage, isRecordMatch, movesSince, ruleValues, runningToolUses, valueAt };
