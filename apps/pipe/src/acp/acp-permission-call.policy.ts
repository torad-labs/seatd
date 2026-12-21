import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * What Desktop's permission rules read of a call `agy` asks leave for (#135, `acp-permission-rules.policy.ts`): the
 * tool its card names, and from the call itself every place it names, its command and its URL. Nothing here is trusted
 * beyond what the call says, and a place the call names anywhere counts, so a call is allowed only for every place it
 * touches.
 */

/** A permission request's call, as far as rules read it. */
interface CallFacts {
  readonly tool: string;
  /** The command, or undefined when the call names none or names it as words that do not join back unchanged. */
  readonly command: string | undefined;
  /** Every path the call names, as named. */
  readonly paths: readonly string[];
  readonly url: string | undefined;
}

const COMMAND_KEYS = ["command", "cmd", "CommandLine"] as const;
const URL_KEYS = ["url", "Url"] as const;
/** Argument names that name a place on disk; any argument so named is a path the call must be allowed for. */
const PATH_KEY = /path|file|dir|folder|cwd|location|target|uri/iu;
const WHITESPACE = /\s/u;
/** Argument names that carry a file's text, never a place. */
const TEXT_KEYS: ReadonlySet<string> = new Set([
  "Content",
  "Replacement",
  "Target",
  "TargetContent",
  "ReplacementContent",
  "CodeContent",
  "content",
  "newText",
  "oldText",
  "old_string",
  "new_string",
]);

function textsOf(value: unknown): readonly string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.filter((part): part is string => typeof part === "string");
  }
  return [];
}

/** The command a call runs: its text, or its words when each is one plain word, so joining them changes nothing. */
function commandOf(raw: JsonRecord): string | undefined {
  for (const key of COMMAND_KEYS) {
    const value = raw[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
    if (Array.isArray(value) && value.length > 0) {
      const words = textsOf(value);
      const isPlain =
        words.length === value.length && words.every((word) => word.length > 0 && !WHITESPACE.test(word));
      if (!isPlain) {
        return undefined;
      }
      return words.join(" ");
    }
  }
  return undefined;
}

/** The facts of `call`, the ACP tool call of a permission request whose card names `tool`. */
function callFactsOf(tool: string, call: JsonRecord): CallFacts {
  const raw = recordField(call, "rawInput") ?? {};
  const paths: string[] = [];
  for (const entry of arrayField(call, "locations")) {
    if (isJsonRecord(entry)) {
      paths.push(...textsOf(entry.path));
    }
  }
  for (const entry of arrayField(call, "content")) {
    if (isJsonRecord(entry) && stringField(entry, "type") === "diff") {
      paths.push(...textsOf(entry.path));
    }
  }
  for (const [key, value] of Object.entries(raw)) {
    if (PATH_KEY.test(key) && !TEXT_KEYS.has(key)) {
      paths.push(...textsOf(value));
    }
  }
  const url = URL_KEYS.map((key) => stringField(raw, key)).find((value) => value !== undefined);
  return { tool, command: commandOf(raw), paths: paths.filter((path) => path.length > 0), url };
}

export type { CallFacts };
export { callFactsOf };
