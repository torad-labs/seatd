import { isJsonRecord } from "./acp-json.policy.ts";
import type { JsonRecord } from "./acp-json.types.ts";

/*
 * What the reply to a settings write says was not applied. Desktop writes a refusal into its own log, so the text names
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

const SETTINGS_REFUSAL = "Unsupported settings; no settings changed.";
const PERMISSIONS_REFUSAL = "Unsupported permissions; no settings changed.";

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

/** The refusal of a settings write of which nothing is taken, as the write's own keys, never their values. */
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
  if (keys.includes(EFFORT_KEY) || keys.includes(ULTRACODE_KEY)) {
    parts.push(`${EFFORT_KEY} needs a non-empty text value and ${ULTRACODE_KEY} true or false.`);
  }
  return parts.join(" ");
}

/** What of a write was not applied, by name alone. */
interface Unapplied {
  /** Its keys, `permissions` not among them. */
  readonly keys: readonly string[];
  /** The kinds of its permissions that hold a rule or a folder not applied as written. */
  readonly permissionKinds?: readonly string[];
  /** Why none of its permissions was applied. */
  readonly permissionsReason?: string | undefined;
  /** Why its effort was not. */
  readonly effortReason?: string | undefined;
}

function unappliedTextOf(unapplied: Unapplied): string {
  const parts: string[] = [];
  if (unapplied.permissionsReason !== undefined) {
    parts.push(unapplied.permissionsReason);
  }
  if (unapplied.keys.length > 0) {
    parts.push(`Keys not applied: ${namesListOf(unapplied.keys)}.`);
  }
  const kinds = [...new Set(unapplied.permissionKinds)];
  if (kinds.length > 0) {
    parts.push(`Rules or folders not applied as written inside: ${namesListOf(kinds)}.`);
  }
  if (unapplied.effortReason !== undefined) {
    parts.push(`${EFFORT_KEY} not applied: ${unapplied.effortReason}`);
  }
  return parts.join(" ");
}

/** The body of the reply to a write the session took: what of it was not applied, or nothing when all of it was. */
function appliedReplyOf(unapplied: Unapplied): JsonRecord {
  const message = unappliedTextOf(unapplied);
  if (message.length === 0) {
    return {};
  }
  return { message };
}

/**
 * The error a write gets whose permissions are not in force though something else of it is. It is no success: Desktop
 * takes one as its deny rules holding, and on an error leaves a mode that asks nothing.
 */
function withoutPermissionsRefusalOf(unapplied: Unapplied): string {
  return `Unsupported permissions; the rest of the write was applied, but for what is named here. ${unappliedTextOf(unapplied)}`;
}

/**
 * The error to a permissions write whose folders were applied by a program that enforces no rule: the kinds of rule
 * that forbid or ask, which are not in force. `agent` names the program.
 */
function unenforcedRulesRefusalOf(
  kinds: readonly string[],
  { agent, unapplied }: { readonly agent: string; readonly unapplied: Unapplied },
): string {
  const parts = [
    `${agent} does not enforce permission rules: the write's ${namesListOf(kinds)} rules are not in force.`,
    "Its folders were applied, and the rest of the write but for what is named here.",
    unappliedTextOf(unapplied),
  ];
  return parts.join(" ").trimEnd();
}

export type { Unapplied };
export {
  appliedReplyOf,
  namesListOf,
  PERMISSIONS_REFUSAL,
  settingsRefusalOf,
  unenforcedRulesRefusalOf,
  withoutPermissionsRefusalOf,
};
