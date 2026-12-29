import { readPipeHarnessMap } from "@seatd/pipe-plan/profile";
import { isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";

/*
 * Which profiles a check override is read from: only a profiles file the daemon takes. The daemon refuses a whole
 * file when one entry neither patches a profile declared before it (by provider or executable name) nor declares a
 * new one with both, or gives a harness that, laid over what the entry patches, lacks what a harness needs; and a
 * daemon that refuses its file does not start, so a check override in such a file would steer the check while the
 * sessions it checks cannot run. This holds those rules for the harnesses the check data names, each with the names
 * of the profile that ships it (`profileNames`): a check-only entry must patch that profile, or give the harness
 * whole as the daemon reads one (`readPipeHarnessMap`, shared with it). The pipe imports no other app, so this is a
 * copy of the daemon's rule, held to it by a test over every profile the daemon ships
 * (`apps/cli/src/cli/doctor-profiles.policy.integration.test.ts`). The daemon, and `seatd doctor`'s profiles line,
 * remain the judge of everything else in the file.
 */

/** The profiles the daemon ships, each patchable by its provider or its executable's name. */
const BUILT_IN_PROFILES: readonly string[] = ["claude", "codex", "openclaw", "agy"];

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

/** The names an entry is known by: its provider and its executable's name. */
function namesOf(entry: JsonRecord): readonly string[] {
  return [stringField(entry, "provider"), ...executableNamesOf(entry)].filter(
    (name): name is string => name !== undefined,
  );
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

/**
 * The first harness the check data names that `entry` gives without patching the profile that ships it and without
 * giving it whole; the names it patches each shipping profile by are added as it goes.
 */
function harnessRefusalOf(entry: JsonRecord, shipping: ReadonlyMap<string, Set<string>>): string | undefined {
  const harnesses = recordField(recordField(entry, "pipeHarnessMap"), "harnesses") ?? {};
  const names = namesOf(entry);
  for (const [harness, shippedBy] of shipping) {
    const isPatch = names.some((name) => shippedBy.has(name));
    if (isPatch) {
      for (const name of names) {
        shippedBy.add(name);
      }
    }
    const isWhole = readPipeHarnessMap(entry.pipeHarnessMap).ok;
    if (harnesses[harness] !== undefined && !isPatch && !isWhole) {
      const by = [...shippedBy].join(" or ");
      return `gives the ${harness} harness without what a harness needs, and patches no profile that has it (give it the provider ${by})`;
    }
  }
  return undefined;
}

/**
 * The profiles a file's check overrides are read from: all of them, or none when the daemon refuses the file.
 * `profileNames` gives, by harness, the names of the profile that ships it.
 */
function acceptedProfiles(
  profiles: unknown,
  profileNames: ReadonlyMap<string, readonly string[]>,
): { readonly profiles: readonly JsonRecord[]; readonly problems: readonly string[] } {
  if (!Array.isArray(profiles)) {
    return { profiles: [], problems: [] };
  }
  const entries: readonly unknown[] = profiles;
  const accepted: JsonRecord[] = [];
  const known = new Set(BUILT_IN_PROFILES);
  const shipping = new Map([...profileNames].map(([harness, names]) => [harness, new Set(names)]));
  for (const [index, entry] of entries.entries()) {
    let refusal = refusalOf(entry, known);
    if (refusal === undefined && isJsonRecord(entry)) {
      refusal = harnessRefusalOf(entry, shipping);
      for (const name of namesOf(entry)) {
        known.add(name);
      }
      accepted.push(entry);
    }
    if (refusal !== undefined) {
      const problem = `profile ${String(index + 1)} ${refusal}; the daemon refuses such a file, so none of its check overrides are used`;
      return { profiles: [], problems: [problem] };
    }
  }
  return { profiles: accepted, problems: [] };
}

export { acceptedProfiles };
