import { isJsonRecord } from "./acp-json.policy.ts";

/*
 * The Desktop skills plugin's `manifest.json`, read the way Splice's Kotlin `DesktopSkillManifest` reads it, within
 * a 512 KiB bound: a top-level object's `skills` array, each entry named by a non-blank `name`, `id` or `skillId`,
 * and an `enabled` flag that, when present, must be a boolean. One malformed entry, or text that will not parse,
 * makes the whole manifest malformed, and every plugin skill stays enabled.
 */

// Allow large Desktop skill lists without handing unbounded JSON to the parser (512 KiB).
const DESKTOP_SKILL_MANIFEST_MAX_BYTES = 524_288;
const NAME_FIELDS = ["name", "id", "skillId"] as const;

/** The names one manifest entry turns off, or `undefined` when the entry is not an entry at all. */
function disabledNamesOfEntry(entry: unknown): readonly string[] | undefined {
  if (!isJsonRecord(entry)) {
    return undefined;
  }
  const names: string[] = [];
  for (const field of NAME_FIELDS) {
    const value = entry[field];
    if (typeof value === "string" && value.trim().length > 0) {
      names.push(value);
    }
  }
  if (names.length === 0) {
    return undefined;
  }
  const { enabled } = entry;
  if (enabled === undefined || enabled === true) {
    return [];
  }
  if (enabled === false) {
    return names;
  }
  return undefined;
}

/**
 * Every name a manifest turns off, or `undefined` when its bytes are not that manifest: over the bound, not UTF-8,
 * not JSON, not an object with a `skills` array, or holding one malformed entry.
 */
function disabledNamesOfManifestBytes(bytes: Uint8Array): ReadonlySet<string> | undefined {
  if (bytes.length > DESKTOP_SKILL_MANIFEST_MAX_BYTES) {
    return undefined;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      return undefined;
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  if (!(isJsonRecord(parsed) && Array.isArray(parsed.skills))) {
    return undefined;
  }
  const disabled = new Set<string>();
  for (const entry of parsed.skills) {
    const names = disabledNamesOfEntry(entry);
    if (names === undefined) {
      return undefined;
    }
    for (const name of names) {
      disabled.add(name);
    }
  }
  return disabled;
}

export { DESKTOP_SKILL_MANIFEST_MAX_BYTES, disabledNamesOfManifestBytes };
