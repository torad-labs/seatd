import { isJsonRecord } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";

/*
 * Field readers for an agent check's data. Each reads one field of a record and either returns its value or
 * appends what is wrong with it, by its path in the profile, to the reader's list of problems.
 */

interface FieldReader {
  readonly at: string;
  readonly record: JsonRecord;
  readonly problems: string[];
}

function fieldOf(reader: FieldReader, key: string): unknown {
  return reader.record[key];
}

function textOf(reader: FieldReader, key: string): string {
  const raw = fieldOf(reader, key);
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw;
  }
  reader.problems.push(`${reader.at}.${key} must be a nonempty string`);
  return "";
}

function optionalTextOf(reader: FieldReader, key: string): string | undefined {
  if (fieldOf(reader, key) === undefined) {
    return undefined;
  }
  return textOf(reader, key);
}

function textWithMarkerOf(reader: FieldReader, key: string): string {
  const text = textOf(reader, key);
  if (text.length > 0 && !text.includes("{marker}")) {
    reader.problems.push(
      `${reader.at}.${key} must hold {marker}, which names the message in the agent's records`,
    );
  }
  return text;
}

function millisecondsOf(reader: FieldReader, key: string): number {
  const raw = fieldOf(reader, key);
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
    return raw;
  }
  reader.problems.push(`${reader.at}.${key} must be a whole number of milliseconds, 0 or more`);
  return 0;
}

/** A duration a scenario may leave out, which is then none. */
function optionalMillisecondsOf(reader: FieldReader, key: string): number {
  if (fieldOf(reader, key) === undefined) {
    return 0;
  }
  return millisecondsOf(reader, key);
}

function switchOf(reader: FieldReader, key: string): boolean {
  const raw = fieldOf(reader, key);
  if (raw === undefined) {
    // A live check consumes agent turns. A missing setting never opts a profile into those turns.
    return false;
  }
  if (typeof raw === "boolean") {
    return raw;
  }
  reader.problems.push(`${reader.at}.${key} must be true or false`);
  return false;
}

function textListOf(reader: FieldReader, key: string): readonly string[] {
  const raw = fieldOf(reader, key);
  if (Array.isArray(raw) && raw.every((word: unknown) => typeof word === "string")) {
    return raw.filter((word: unknown): word is string => typeof word === "string");
  }
  reader.problems.push(`${reader.at}.${key} must be a list of strings`);
  return [];
}

/** The nested record at `key` as a reader of its own, or undefined with the problem said. */
function nestedOf(reader: FieldReader, key: string): FieldReader | undefined {
  const raw = fieldOf(reader, key);
  if (isJsonRecord(raw)) {
    return { at: `${reader.at}.${key}`, record: raw, problems: reader.problems };
  }
  reader.problems.push(`${reader.at}.${key} must be an object`);
  return undefined;
}

/** A record of strings by key, such as a rule's `match`. */
function stringMapOf(reader: FieldReader, key: string): Readonly<Record<string, string>> {
  const nested = nestedOf(reader, key);
  if (nested === undefined) {
    return {};
  }
  const entries = Object.entries(nested.record);
  if (entries.length === 0 || entries.some(([, value]) => typeof value !== "string")) {
    reader.problems.push(`${nested.at} must map at least one record path to the string it holds`);
    return {};
  }
  return Object.fromEntries(
    entries.filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

export type { FieldReader };
export {
  millisecondsOf,
  nestedOf,
  optionalMillisecondsOf,
  optionalTextOf,
  stringMapOf,
  switchOf,
  textListOf,
  textOf,
  textWithMarkerOf,
};
