import { COMMAND_SPECS } from "./command-spec.policy.ts";

const CAPITAL = /[A-Z]/gu;

const CANONICAL_NAMES: ReadonlyMap<string, string> = new Map(
  Object.keys(COMMAND_SPECS).map((legacy) => [
    legacy,
    legacy.replace(CAPITAL, (letter) => `-${letter.toLowerCase()}`),
  ]),
);

/** Short names a person types for a command. Help and suggestions keep to the full spellings. */
const SHORT_NAMES: ReadonlyMap<string, string> = new Map([
  ["ps", "list"],
  ["send", "sendMessage"],
]);

function acceptedNames(): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const [legacy, canonical] of CANONICAL_NAMES) {
    names.set(canonical, legacy);
    names.set(legacy, legacy);
  }
  return names;
}

const ACCEPTED_NAMES: ReadonlyMap<string, string> = acceptedNames();
const ALL_NAMES: readonly string[] = Object.freeze([...ACCEPTED_NAMES.keys()]);

/** The unchanged internal command name for either accepted spelling, or for a short name. */
function resolveCommandName(word: string): string | undefined {
  return ACCEPTED_NAMES.get(word) ?? SHORT_NAMES.get(word);
}

/** The spelling shown in help and suggestions. */
function canonicalNameOf(legacy: string): string {
  return CANONICAL_NAMES.get(legacy) ?? legacy;
}

function aliasesOf(legacy: string): readonly string[] {
  const internal = resolveCommandName(legacy);
  if (internal !== undefined && canonicalNameOf(internal) !== internal) {
    return [internal];
  }
  return [];
}

function allCommandNames(): readonly string[] {
  return ALL_NAMES;
}

export { aliasesOf, allCommandNames, canonicalNameOf, resolveCommandName };
