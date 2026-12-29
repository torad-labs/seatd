import { ALL_COMMAND_NAMES, canonicalNameOf, resolveCommandName } from "./command-alias.policy.ts";
import { COMMAND_SPECS, type CommandName } from "./command-spec.policy.ts";
import { HELP_FAMILY_NAMES } from "./help-family.policy.ts";
import { GENERAL_OPTIONS } from "./usage.policy.ts";

const MAX_EDIT_DISTANCE = 3;
const CHARS_PER_EDIT = 3;

const COMMAND_NAMES: readonly string[] = [...ALL_COMMAND_NAMES, "help", ...HELP_FAMILY_NAMES];
const GLOBAL_FLAGS: readonly string[] = GENERAL_OPTIONS.flatMap(([synopsis]) =>
  synopsis.split(", ").map((option) => option.split(" ", 1)[0] ?? option),
);

const SYNONYMS: ReadonlyMap<string, CommandName> = new Map([
  ["ls", "list"],
  ["listseats", "list"],
  ["list-seats", "list"],
  ["rm", "stop"],
  ["kill", "stop"],
  ["read", "readScreen"],
  ["screen", "readScreen"],
  ["peek", "readScreen"],
  ["inspect", "status"],
]);

/** Edits are insertions, deletions, substitutions, or adjacent transpositions. */
function editDistance(word: string, candidate: string): number {
  let before = new Uint16Array(candidate.length + 1);
  let previous = Uint16Array.from(before, (_, index) => index);
  for (let row = 1; row <= word.length; row += 1) {
    const current = new Uint16Array(candidate.length + 1);
    current[0] = row;
    for (let col = 1; col <= candidate.length; col += 1) {
      let substitution = previous[col - 1] ?? 0;
      if (word[row - 1] !== candidate[col - 1]) {
        substitution += 1;
      }
      const deletion = (previous[col] ?? 0) + 1;
      const insertion = (current[col - 1] ?? 0) + 1;
      let distance = Math.min(substitution, deletion, insertion);
      if (
        row > 1 &&
        col > 1 &&
        word[row - 2] === candidate[col - 1] &&
        word[row - 1] === candidate[col - 2]
      ) {
        distance = Math.min(distance, (before[col - 2] ?? 0) + 1);
      }
      current[col] = distance;
    }
    before = previous;
    previous = current;
  }
  return previous[candidate.length] ?? 0;
}

function canonicalSpelling(name: string): string {
  return canonicalNameOf(resolveCommandName(name) ?? name);
}

function winsTie(name: string, best: string, options: { readonly lower: string }): boolean {
  const isPrefix = name.toLowerCase().startsWith(options.lower);
  const isBestPrefix = best.toLowerCase().startsWith(options.lower);
  if (isPrefix !== isBestPrefix) {
    return isPrefix;
  }
  const isCanonical = canonicalSpelling(name) === name;
  const isBestCanonical = canonicalSpelling(best) === best;
  if (isCanonical !== isBestCanonical) {
    return isCanonical;
  }
  return name < best;
}

function closestName(word: string, names: readonly string[]): string | undefined {
  const lower = word.toLowerCase();
  let bestDistance = Math.max(1, Math.min(MAX_EDIT_DISTANCE, Math.floor(lower.length / CHARS_PER_EDIT)));
  let best: string | undefined;
  for (const name of names) {
    if (Math.abs(lower.length - name.length) <= bestDistance) {
      const distance = editDistance(lower, name.toLowerCase());
      if (
        distance <= bestDistance &&
        (best === undefined || distance < bestDistance || winsTie(name, best, { lower }))
      ) {
        bestDistance = distance;
        best = name;
      }
    }
  }
  return best;
}

function suggestCommand(word: string): string | undefined {
  const match = SYNONYMS.get(word.toLowerCase()) ?? closestName(word, COMMAND_NAMES);
  if (match === undefined) {
    return undefined;
  }
  return canonicalSpelling(match);
}

function suggestFlag(command: CommandName | undefined, flag: string): string | undefined {
  let spec: (typeof COMMAND_SPECS)[CommandName] | undefined;
  if (command !== undefined) {
    spec = COMMAND_SPECS[command];
  }
  const flags = [...GLOBAL_FLAGS, ...(spec?.valueFlags ?? []), ...(spec?.switchFlags ?? [])];
  if (flags.includes(flag)) {
    return undefined;
  }
  return closestName(flag, flags);
}

export { suggestCommand, suggestFlag };
