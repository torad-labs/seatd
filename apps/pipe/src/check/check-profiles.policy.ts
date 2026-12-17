import { isJsonRecord, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";

/*
 * Which profiles a check override is read from: only a profiles file the daemon takes. The daemon refuses a whole
 * file when one entry neither patches a profile declared before it (by provider or executable name) nor declares a
 * new one with both, and a daemon that refuses its file does not start, so a check override in such a file would
 * steer the check while the sessions it checks cannot run. This holds that rule, the one a check-only entry breaks;
 * the daemon (and `seatd doctor`'s profiles line) remains the judge of everything else in the file.
 */

/** The profiles the daemon ships, each patchable by its provider or its executable's name. */
const BUILT_IN_PROFILES: readonly string[] = ["claude", "codex", "openclaw"];

/** Why the daemon refuses an entry, in the daemon's own words. */
const REFUSALS: Readonly<Record<"notObject" | "noName" | "noProvider", string>> = {
  notObject: "is not an object",
  noName:
    'has no executable and patches no profile declared before it (give it a provider, such as "claude")',
  noProvider: "declares a new profile with no provider",
};

/** An entry's executable's file name, as the daemon reads it from a path, `{name}` or `{basename}`; none or one. */
function executableNamesOf(entry: JsonRecord): readonly string[] {
  const { executable } = entry;
  const paths: string[] = [];
  if (typeof executable === "string") {
    paths.push(executable);
  } else if (isJsonRecord(executable)) {
    const path = stringField(executable, "name") ?? stringField(executable, "basename");
    if (path !== undefined) {
      paths.push(path);
    }
  }
  return paths.map((path) => path.slice(path.lastIndexOf("/") + 1));
}

/** Why the daemon refuses an entry, by the names declared before it; undefined when it takes it. */
function refusalOf(entry: unknown, known: ReadonlySet<string>): string | undefined {
  if (!isJsonRecord(entry)) {
    return REFUSALS.notObject;
  }
  const provider = stringField(entry, "provider");
  const executables = executableNamesOf(entry);
  const isPatch = [provider, ...executables].some((name) => name !== undefined && known.has(name));
  if (isPatch) {
    return undefined;
  }
  if (executables.length === 0) {
    return REFUSALS.noName;
  }
  if (provider === undefined) {
    return REFUSALS.noProvider;
  }
  return undefined;
}

/** The profiles a file's check overrides are read from: all of them, or none when the daemon refuses the file. */
function acceptedProfiles(profiles: unknown): {
  readonly profiles: readonly unknown[];
  readonly problems: readonly string[];
} {
  if (!Array.isArray(profiles)) {
    return { profiles: [], problems: [] };
  }
  const entries: readonly unknown[] = profiles;
  const known = new Set(BUILT_IN_PROFILES);
  for (const [index, entry] of entries.entries()) {
    const refusal = refusalOf(entry, known);
    if (refusal !== undefined) {
      const problem = `profile ${String(index + 1)} ${refusal}; the daemon refuses such a file, so none of its check overrides are used`;
      return { profiles: [], problems: [problem] };
    }
    if (isJsonRecord(entry)) {
      for (const name of [stringField(entry, "provider"), ...executableNamesOf(entry)]) {
        if (name !== undefined) {
          known.add(name);
        }
      }
    }
  }
  return { profiles: entries, problems: [] };
}

export { acceptedProfiles, BUILT_IN_PROFILES };
