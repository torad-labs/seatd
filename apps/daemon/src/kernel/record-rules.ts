import { isJsonRecord } from "./json-shape.ts";

/*
 * How a profile's record rules read a program's own JSON records (docs/harness-profiles.md section 14), as plain data: a rule
 * matches a record whose fields equal its `match`, a dotted name reaching into an object, and reads the string at its
 * `field`. A rule with `each` reads the record's list at that name, item by item, an item counting when its fields
 * equal the rule's `where`, and reads `field` on the item. The inbox reads with them
 * a message's fate and which tool uses a turn still runs, and a terminal seat's program which records end its turn.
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

/** The rules that name a tool use's start and its end. */
interface ToolUseRules {
  readonly toolStarted: readonly RecordRule[];
  readonly toolEnded: readonly RecordRule[];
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

function isRecordMatch(record: unknown, match: Readonly<Record<string, string>>): boolean {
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

export type { RecordRule };
export { isRecordMatch, ruleValues, runningToolUses, valueAt };
