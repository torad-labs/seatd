import { isJsonRecord } from "./acp-json.policy.ts";

/*
 * What a refused settings write says about itself. Desktop writes the refusal into its own log, so the text names
 * what was not applied (the keys of the write) and never a value: a rule text, a folder or any setting can be
 * private. Key names come from the other side, so the list is capped, each name is cut and stripped to a plain
 * name, and the list is sorted so the same write always reads the same. Stripping can make two different keys print
 * alike, so a list is never an exact count of distinct keys.
 */

const MAX_LISTED_NAMES = 8;
const MAX_NAME_LENGTH = 40;
const NOT_NAME_CHARACTER = /[^A-Za-z0-9_.:$-]/gu;
const CUT_MARK = "...";
const NO_NAME = "(unnamed)";
const EFFORT_KEY = "effortLevel";
const ULTRACODE_KEY = "ultracode";
/** The keys a write may carry beside each other (`acp-flag-settings.policy.ts`). */
const TAKEN_BESIDE: ReadonlySet<string> = new Set([EFFORT_KEY, ULTRACODE_KEY]);

const SETTINGS_REFUSAL = "Unsupported settings; no settings changed.";
const PERMISSIONS_REFUSAL = "Unsupported permissions; no settings changed.";
const NOTHING_APPLIED = "Nothing in the write was applied";

function plainNameOf(raw: string): string {
  const plain = raw.replace(NOT_NAME_CHARACTER, "");
  if (plain.length === 0) {
    return NO_NAME;
  }
  if (plain.length > MAX_NAME_LENGTH) {
    return `${plain.slice(0, MAX_NAME_LENGTH)}${CUT_MARK}`;
  }
  return plain;
}

function compareText(left: string, right: string): -1 | 0 | 1 {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/** The names as one stable line: plain, sorted, at most `MAX_LISTED_NAMES`, and how many were left out. */
function namesListOf(names: readonly string[]): string {
  const plain = names.map(plainNameOf).sort(compareText);
  const shown = plain.slice(0, MAX_LISTED_NAMES);
  const list = shown.join(", ");
  const leftOut = plain.length - shown.length;
  if (leftOut === 0) {
    return list;
  }
  return `${list} and ${leftOut} more not listed`;
}

/** The refusal of a settings write `agy` does not take, as the write's own keys, never their values. */
function settingsRefusalOf(settings: unknown): string {
  if (settings === undefined) {
    return `${SETTINGS_REFUSAL} The write carried no settings object.`;
  }
  if (!isJsonRecord(settings)) {
    return `${SETTINGS_REFUSAL} The write's settings were not an object.`;
  }
  const keys = Object.keys(settings);
  if (keys.length === 0) {
    return `${SETTINGS_REFUSAL} The settings object had no keys.`;
  }
  const parts = [SETTINGS_REFUSAL, `Keys not applied: ${namesListOf(keys)}.`];
  const others = keys.filter((key) => !TAKEN_BESIDE.has(key));
  if (others.length === 0) {
    parts.push(`${EFFORT_KEY} needs a non-empty text value and ${ULTRACODE_KEY} true or false.`);
  } else if (keys.includes(EFFORT_KEY)) {
    parts.push(
      `${NOTHING_APPLIED}, ${EFFORT_KEY} included; ${EFFORT_KEY} is passed alone or with ${ULTRACODE_KEY} beside it.`,
    );
  } else {
    parts.push(`${NOTHING_APPLIED}.`);
  }
  return parts.join(" ");
}

/**
 * The answer to a permissions write whose folders were applied by a program that enforces no rule: the kinds of rule
 * that forbid or ask, which are not in force. `agent` names the program.
 */
function unenforcedRulesRefusalOf(kinds: readonly string[], agent: string): string {
  return (
    `${agent} does not enforce permission rules: the write's ${namesListOf(kinds)} rules are not in force. ` +
    "Its folders were applied."
  );
}

export { NOTHING_APPLIED, namesListOf, PERMISSIONS_REFUSAL, settingsRefusalOf, unenforcedRulesRefusalOf };
